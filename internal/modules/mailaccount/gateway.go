package mailaccount

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strings"

	"go.uber.org/zap"

	"nexemail/core/response"
	"nexemail/internal/mail/settings"
)

// Gateway 是 Stalwart 管理面需要的能力（真实实现是 *stalwart.Client，测试里注入假实现）。
// 只有开通、口令轮换、目录停用与别名流程会用它；webmail 数据面（internal/mail/jmap）
// 走的是用户自己的凭据，管理密钥永远不会出现在那条路径上。
//
// 形状由实测决定（Stalwart 0.16.26 社区版）：
//   - 账号 id 就是它的 JMAP accountId，所以不再区分 accountID / principalID；
//   - domainID 在创建与更新时都是必填，别名条目也要带；
//   - 一个账号只有一把 Password 凭据，因此只有「设置/清空凭据」，没有「签发可吊销的应用口令」。
type Gateway interface {
	EnsureDomain(ctx context.Context, domain string) (domainID string, err error)
	EnsureAccount(ctx context.Context, domainID, email, password string) (accountID string, err error)
	SetCredential(ctx context.Context, domainID, accountID, password string) error
	DisableLogin(ctx context.Context, domainID, accountID string) error
	SetAliases(ctx context.Context, domainID, accountID string, locals []string) error
}

// Option 是 NewService 的注入项。
type Option func(*Service)

// WithGateway 注入 Stalwart 管理面。
func WithGateway(gw Gateway) Option { return func(s *Service) { s.gw = gw } }

// WithSettings 注入邮箱运行期配置。
func WithSettings(cfg *settings.Config) Option { return func(s *Service) { s.cfg = cfg } }

// WithLogger 注入日志（只记对象名/方法名/状态码一类信息）。
func WithLogger(l *zap.Logger) Option {
	return func(s *Service) {
		if l != nil {
			s.log = l
		}
	}
}

// NotConfiguredMsg 是缺部署级配置时的统一提示（不含任何密钥内容）。
const NotConfiguredMsg = "邮件服务未配置：请设置 NEXADMIN_MAIL_URL，并至少配一组管理面凭据" +
	"（NEXADMIN_MAIL_ADMIN_KEY，或社区版可用的 NEXADMIN_MAIL_ADMIN_USER / NEXADMIN_MAIL_ADMIN_PASSWORD）"

// gateway 返回可用管理面；没配好就返回 503，不 panic、不回显密钥。
func (s *Service) gateway() (Gateway, error) {
	if s.gw == nil {
		return nil, response.Unavailable("error.gateway_missing")
	}
	if s.cfg == nil || !s.cfg.Ready() {
		return nil, response.Unavailable("error.mail_not_configured")
	}
	return s.gw, nil
}

// Settings 暴露运行期配置（附件上限等给上游用）；返回的对象里 adminKey 是不可见的。
func (s *Service) Settings() *settings.Config {
	if s.cfg == nil {
		return settings.Defaults()
	}
	return s.cfg
}

// ============================================================================
// 凭据打码的唯一出口（本包所有「上游错误 → 对外可见文本」都必须走这里）
//
// 硬不变式：邮箱口令、管理口令 / API key 一律不得出现在 API 响应体、错误串、
// mail_sync_log.detail 或应用日志里；一次性明文只允许在「创建/重置成功那一次响应」中出现。
//
// 为什么必须有这一层：上游错误的 Detail 是**上游控制的原文**（internal/mail/stalwart/client.go
// 的 Error 结构，112-153 行），而 Stalwart 0.16.26 的 bootstrap 会把永久管理员口令原样回显——
// 「detail 里带口令」是已知形态，不是假想。所以：
//   - safeText      ：错误 → 可公开的文本（先打码、后截断）——唯一实现，别处不许自己拼；
//   - s.upstreamErr ：错误 → *response.Error（响应体与调用方看到的串）；
//   - safeDetail    ：错误 → mail_sync_log.detail（recordSync 用它）。
// 三者共用同一份凭据清单（guardSecrets = 调用点显式传入的 + 部署级管理凭据）。
//
// 打码过的错误会带上它用过的凭据（secretCarrier），于是**离开本包的 error 天然干净**，
// 下游（internal/mail/sync 的补偿 worker：它拿不到明文，也无从打码）只需转述，不必知情。
// ============================================================================

// redactionMark 是凭据在对外文本里的替代品；保留它可以让人看出「这里抹掉了一段」。
const redactionMark = "***"

// minSecretLen 是参与打码的最短长度：短于 4 的串（比如测试里的占位值）当成 needle
// 会把普通词一起吃掉，得不偿失；真实凭据（口令 22 字符、API key 数十字符）都远超这个下限。
const minSecretLen = 4

// secretCarrier 是「这条错误已经打过码，并且这些是当时用过的凭据」。
// recordSync / worker 再处理同一条错误时靠它把凭据清单续上，而不是在调用点重新摸一遍。
type secretCarrier interface {
	carriedSecrets() []string
}

type scrubbedError struct {
	msg     string
	inner   error
	secrets []string
}

func (e *scrubbedError) Error() string { return e.msg }
func (e *scrubbedError) Unwrap() error { return e.inner }

// carriedSecrets 返回明文清单。它只在包内被 redactSecrets 用作查找目标，
// 任何情况下都不许把它拼进文本、日志或返回值。
func (e *scrubbedError) carriedSecrets() []string { return e.secrets }

// guardSecrets 汇总「这一轮真正用过的所有明文凭据」：
//   - extra：调用点手上的（doProvision 新签发的邮箱口令、pushPrincipal 从 cred_cipher
//     解出来的当前口令、IssuePassword 的新口令）；
//   - 加上部署级管理凭据（Bearer API key、Basic 口令、以及会进 Authorization 头的
//     `user:pass` 组合串）——settings.Config 的 getter 是这条路径上唯一的取用方式。
//
// 这些值只当作「要抹掉的子串」使用：绝不返回、绝不拼接、绝不写日志。
func (s *Service) guardSecrets(extra ...string) []string {
	out := make([]string, 0, len(extra)+3)
	out = append(out, extra...)
	if s != nil && s.cfg != nil {
		adminPass := s.cfg.AdminPassword()
		out = append(out, s.cfg.AdminKey(), adminPass)
		if u := s.cfg.AdminUser(); u != "" && adminPass != "" {
			out = append(out, u+":"+adminPass)
		}
	}
	return out
}

// upstreamErr 把上游错误压成 503，**文本已经打过码**。
// 注意 title/detail 可以保留（运维要看懂原因），只有凭据子串被替换成 ***；
// 先打码后截断（clipText）是刻意的顺序：反过来切在凭据中间会留下半个尾巴。
func (s *Service) upstreamErr(err error, secrets ...string) error {
	if err == nil {
		return nil
	}
	used := s.guardSecrets(secrets...)
	detail := safeText(err, used...)
	base := response.Unavailable("error.upstream_failed", detail)
	if len(credentialNeedles(used...)) == 0 {
		return base // 这一轮没有任何凭据可打码：不必包装，少一层错误链。
	}
	return &scrubbedError{msg: detail, inner: base, secrets: used}
}

// safeText 是「错误 → 可公开文本」的唯一实现：打码 + 截断。
func safeText(err error, secrets ...string) string {
	if err == nil {
		return ""
	}
	// 续上生产端用过的凭据：于是任何一环忘了传 secrets 也不会变成泄漏。
	list := append([]string(nil), secrets...)
	var carrier secretCarrier
	if errors.As(err, &carrier) {
		list = append(list, carrier.carriedSecrets()...)
	}
	return clipText(redactSecrets(err.Error(), list...))
}

// redactedError 对外文本已打码，但保留错误链（errors.Is / As 照常工作）。
// 用在"错误要顺着框架的 c.Errors 进请求日志与操作日志"的路径上：
// 直接 Wrap 上游原文会把 detail（可能带凭据形态）写进两张日志表。
type redactedError struct {
	msg   string
	cause error
}

func (e *redactedError) Error() string { return e.msg }
func (e *redactedError) Unwrap() error { return e.cause }

// redacted 是错误出门前的最后一道：文本走 safeText（唯一的打码实现），链不断。
func (s *Service) redacted(err error) error {
	if err == nil {
		return nil
	}
	return &redactedError{msg: safeText(err, s.guardSecrets()...), cause: err}
}

// safeDetail 生成 mail_sync_log.detail（后台可读的表）。它是 safeText 的台账别名——
// 保留这个名字是为了让「台账」与「响应」两条路在代码里都指回同一个打码实现。
func safeDetail(err error, secrets ...string) string { return safeText(err, secrets...) }

// redactSecrets 把文本里出现的明文凭据换成 ***（只替换凭据子串，不吞整条消息）。
func redactSecrets(text string, secrets ...string) string {
	needles := credentialNeedles(secrets...)
	if len(needles) == 0 || text == "" {
		return text
	}
	for _, n := range needles {
		text = strings.ReplaceAll(text, n, redactionMark)
	}
	// 大小写兜底：上游可能把值规范化成大写/小写（或首字母大写）再回显。
	// 每条错误都要现搭一个正则：这是错误路径，不在热循环里，不值得为它加缓存。
	if re, err := caseInsensitiveAlt(needles); err == nil {
		text = re.ReplaceAllString(text, redactionMark)
	}
	return text
}

// caseInsensitiveAlt 把 needles 编成一条 (?i)(?:a|b|…) 的正则。
// QuoteMeta 保证凭据里的正则元字符（. * + ? ( ) [ ]…）只按字面匹配。
func caseInsensitiveAlt(needles []string) (*regexp.Regexp, error) {
	escaped := make([]string, len(needles))
	for i, n := range needles {
		escaped[i] = regexp.QuoteMeta(n)
	}
	return regexp.Compile(`(?i)(?:` + strings.Join(escaped, "|") + `)`)
}

// credentialNeedles 把一个明文凭据展开成「它在错误文本里可能被回显的形态」，去重后返回。
//
// 覆盖到的形态（做到）：
//   - 原样（detail 直接回显提交的 password 字段）；
//   - 忽略大小写（由 redactSecrets 的第二遍正则负责，这里只负责去重）；
//   - JSON 转义与 JSON 的 HTML 转义（`"`→`\"`、`&`→`\u0026`）；
//   - URL 转义（凭据被拼进 URL 后回显）；
//   - 整串凭据的 base64 四种变体（Std / URL × 带填充 / 不带填充）——
//     Basic 头 `Authorization: Basic base64(user:pass)` 就是这一类，所以
//     guardSecrets 也显式传入了 `user:pass` 组合串。
//
// 覆盖不到的形态（做不到，别当成已防住）：
//   - 凭据被**截断**（上游只回显前 8 位）后回显；
//   - 凭据被哈希 / 加盐 / 加密后回显（那已经不是这把凭据，但也不该把它当无害）；
//   - 凭据夹在**更长的 base64 块**中间（比如整个请求体被 base64）：偏移量不可预知，
//     要靠解码整块再扫描，而解码回来的东西本身又可能是别的凭据——本包不做这种猜测；
//   - 未知编码链（gzip 后再 base64、二次 URL 编码等）。
//
// 这些残余面交给 internal/mail/sync 的 sanitizeDetail 做「形态兜底」（不是主防线）。
func credentialNeedles(secrets ...string) []string {
	seen := make(map[string]bool, len(secrets)*8)
	out := make([]string, 0, len(secrets)*8)
	add := func(v string) {
		if len(v) < minSecretLen {
			return
		}
		// 去重用大小写无关的 key：(?i) 那一遍已经覆盖大小写变体。
		k := strings.ToLower(v)
		if seen[k] {
			return
		}
		seen[k] = true
		out = append(out, v)
	}
	for _, sec := range secrets {
		if sec == "" {
			continue
		}
		add(sec)
		if trimmed := strings.TrimSpace(sec); trimmed != sec {
			add(trimmed) // 配置读取时可能带空白；两种形态都试。
		}
		for _, enc := range encodingsOf(sec) {
			add(enc)
		}
	}
	return out
}

// encodingsOf 枚举可反推的转义/编码形态（长度相同、大小写无关或本身即 ASCII 子集的才有效）。
func encodingsOf(sec string) []string {
	out := make([]string, 0, 7)
	out = append(out,
		base64.StdEncoding.EncodeToString([]byte(sec)),
		base64.URLEncoding.EncodeToString([]byte(sec)),
		base64.RawStdEncoding.EncodeToString([]byte(sec)),
		base64.RawURLEncoding.EncodeToString([]byte(sec)),
		url.QueryEscape(sec),
		jsonEscapeHTML(sec),
		jsonEscapeRaw(sec),
	)
	return out
}

// jsonEscapeHTML 是 Go encoding/json 默认（含 HTML escape）的字符串体内形态。
func jsonEscapeHTML(s string) string {
	b, err := json.Marshal(s)
	if err != nil || len(b) < 2 {
		return s
	}
	return string(b[1 : len(b)-1])
}

// jsonEscapeRaw 是关掉 HTML escape 的形态（Rust/serde 这类上游走的是这一种）。
func jsonEscapeRaw(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return s
	}
	out := strings.TrimSuffix(buf.String(), "\n")
	if len(out) >= 2 && strings.HasPrefix(out, `"`) && strings.HasSuffix(out, `"`) {
		return out[1 : len(out)-1] // 去掉 JSON 字符串自己的引号：needle 要匹配的是值，不是定界符。
	}
	return out
}

// isClientErr 判断是不是「不值得记台账」的调用方错误（400 / 404），避免坏 ID 刷满补偿队列。
// isClientErr 判断是不是「不值得记台账」的调用方错误（400 / 403 / 404 / 409），
// 避免坏 ID 或重复点击把补偿队列刷满：409 在这里只可能是本地语义冲突
// （已开通、别名已存在），补偿重放它一万次也不会变成成功。
// 上游自己返回的冲突一律被 s.upstreamErr 包成 503，不会被这一条吞掉。
func isClientErr(err error) bool {
	var e *response.Error
	if !errors.As(err, &e) {
		return false
	}
	return e.Status == 400 || e.Status == 404 || e.Status == 403 || e.Status == 409
}

func clipText(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= 500 {
		return s
	}
	// 按 rune 截，不按字节截：上游的 validationFailed detail 常带中文，
	// s[:500] 正好切在半个字上会写出非法 UTF-8，而 utf8mb4 列会直接拒收（Error 1366），
	// 结果是「一条错误详情把台账写入打挂」。sync.clip 与 stalwart.clip 同理。
	if r := []rune(s); len(r) > 500 {
		return string(r[:500]) + "…"
	}
	return s
}

func orDefault(v, def string) string {
	if strings.TrimSpace(v) == "" {
		return def
	}
	return strings.TrimSpace(v)
}
