// Package jmap 是 NexAdmin 到 Stalwart 的 JMAP 信封代理。
//
// 它刻意不重新建模 JMAP 方法：浏览器原样构造 methodCalls，代理只做三件事——
// 校验 accountId 归属、注入服务端保管的凭据、原样转发与回传。
// Stalwart 私有的 x: 管理对象不属于本包（见 internal/mail/stalwart），
// 代理会显式拒绝它们，避免管理面从浏览器可达。
package jmap

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// SessionPath 是 JMAP session resource 的固定路径（RFC 8620 §2.2）。
const SessionPath = "/.well-known/jmap"

// 数据面入口：浏览器只认这三个相对路径，凭据从不出现在其中。
const (
	ProxyAPIPath     = "/api/v1/mail/jmap"
	ProxyUploadPath  = "/api/v1/mail/blob/{accountId}"
	ProxyDownloadURL = "/api/v1/mail/blob/{accountId}/{blobId}?type={type}&name={name}"
)

// Resolver 把「NexAdmin 用户 + Stalwart accountId」换成可用的凭据。
// 归属不成立或账号停用时必须返回错误，代理据此拒绝转发。
//
// 凭据的形式是 `邮箱地址:口令`：实测（Stalwart 0.16.26）数据面只接受 Basic，
// Bearer <邮箱口令> 一律 401，所以约定由 Resolver 组装成这一串，代理只把它 base64 进请求头。
type Resolver interface {
	CredentialFor(ctx context.Context, userID int64, accountID string) (string, error)
}

// basicHeader 把凭据拼成上游 Authorization 头。返回值含明文口令：
// 绝不允许写日志、拼进错误串或回给浏览器。
func basicHeader(cred string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(cred))
}

// AccountPicker 在浏览器没指定 accountId 时选出该用户的默认邮箱。
// 一期不做多账号切换，只用来让「进邮箱页」这一步不需要前端先猜。
type AccountPicker interface {
	FirstAccountFor(ctx context.Context, userID int64) (string, error)
}

// Options 是代理的边界参数。
type Options struct {
	Timeout time.Duration
	// MaxCall 是单次 JMAP 请求体的上限（字节）。正文与附件走 blob，不进这里。
	MaxCall int64
	// MaxBlob 是单个附件的大小上限（字节）。
	MaxBlob int64
	// Blocked 判断某个文件名是否命中危险扩展名黑名单；nil 表示不拦。
	Blocked func(name string) bool
	// Picker 让「GET /mail/session」在不带 accountId 时也能工作；nil 表示必须显式带。
	Picker AccountPicker
}

type Proxy struct {
	base string
	hc   *http.Client
	res  Resolver
	pick AccountPicker
	opts Options

	mu   sync.Mutex
	sess map[string]*session
}

// session 缓存的是上游 session 文档与从中取出的三个端点模板。
// 按凭据散列缓存 60 秒：口令轮换后自然失效，不需要显式清理。
type session struct {
	doc       map[string]any
	api       string
	upload    string
	download  string
	expiresAt time.Time
}

const sessionTTL = 60 * time.Second

func NewProxy(baseURL string, res Resolver, opts Options) *Proxy {
	if opts.Timeout <= 0 {
		opts.Timeout = 30 * time.Second
	}
	if opts.MaxCall <= 0 {
		opts.MaxCall = 4 << 20
	}
	base := trimAdminBase(baseURL)
	return &Proxy{
		base: base,
		hc: &http.Client{
			Timeout:       opts.Timeout,
			CheckRedirect: sameHostRedirect(base),
		},
		res:  res,
		pick: opts.Picker,
		opts: opts,
		sess: map[string]*session{},
	}
}

// trimAdminBase 去掉配置里可能带的 userinfo：NEXADMIN_MAIL_URL 一旦被写成
// https://user:pass@mail.corp，那个串会跟着 base 进入每一次出站请求与错误信息，
// 等于把凭据抄进日志。管理面客户端有同名处理（stalwart.trimAdminBase），数据面也要有。
func trimAdminBase(raw string) string {
	raw = strings.TrimRight(raw, "/")
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	u.User = nil
	return strings.TrimRight(u.String(), "/")
}

// SessionFor 取上游 session 文档（含端点模板），按凭据短期缓存。
// Call 是服务端内部（定时发送 worker）使用的 JMAP 调用入口：
// 凭据由调用方从台账取出，响应体原样返回；不经过浏览器的 /mail/jmap 路由。
func (p *Proxy) Call(ctx context.Context, cred string, body []byte) (int, []byte, error) {
	if p.base == "" {
		return 0, nil, ErrNotConfigured
	}
	s, err := p.session(ctx, cred)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.api, bytes.NewReader(body))
	if err != nil {
		return 0, nil, ErrUpstream
	}
	req.Header.Set("Authorization", basicHeader(cred))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := p.hc.Do(req)
	if err != nil {
		return 0, nil, ErrUpstream
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, p.opts.MaxCall))
	if err != nil {
		return resp.StatusCode, nil, ErrUpstream
	}
	return resp.StatusCode, data, nil
}

func (p *Proxy) SessionFor(ctx context.Context, cred string) (map[string]any, error) {
	s, err := p.session(ctx, cred)
	if err != nil {
		return nil, err
	}
	return s.doc, nil
}

func (p *Proxy) session(ctx context.Context, cred string) (*session, error) {
	if p.base == "" {
		return nil, ErrNotConfigured
	}
	key := hash(cred)

	p.mu.Lock()
	if s, ok := p.sess[key]; ok && time.Now().Before(s.expiresAt) {
		p.mu.Unlock()
		return s, nil
	}
	p.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.base+SessionPath, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", basicHeader(cred))
	req.Header.Set("Accept", "application/json")

	resp, err := p.hc.Do(req)
	if err != nil {
		return nil, ErrUpstream
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, ErrUpstream
	}

	var doc map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		return nil, ErrUpstream
	}
	// 上游 session 里的三个 URL 是**绝对地址，带它自己配置的主机名**（实测：apiUrl =
	// https://mail.local.test/jmap/）。代理绝不能照着它去拨号——那等于让上游决定我们连哪台机器，
	// 而且当 Stalwart 的 server.hostname 与应用服务器能解析到的地址不一致时直接连不上。
	// 所以这里只取它的 path 与 query 模板，主机与 scheme 一律用部署时配置的 base。
	api := toTemplateOn(p.base, doc["apiUrl"])
	upload := toTemplateOn(p.base, doc["uploadUrl"])
	download := toTemplateOn(p.base, doc["downloadUrl"])
	if api == "" {
		return nil, ErrUpstream
	}

	s := &session{
		doc:       doc,
		api:       api,
		upload:    upload,
		download:  download,
		expiresAt: time.Now().Add(sessionTTL),
	}
	// 客户端配置页要告诉用户 IMAP/SMTP 主机名。Stalwart 各协议同机部署（实测一个二进制广播
	// 全部端口），所以主机名就是配置的 base 那台；不填的话前端只能退回「当前站点域名」，
	// 那是管理后台的主机，用户照着配第三方客户端必然连错机器。
	if u, err := url.Parse(p.base); err == nil && u.Hostname() != "" {
		doc["imapHost"] = u.Hostname()
		doc["smtpHost"] = u.Hostname()
	}
	// 代理自己的单附件上限（后台「系统设置」的 mail.max_attachment_mb，默认 25MB）。
	// 前端需要它才能**在上传之前**就拦住：上游的 maxSizeUpload 是另一回事，
	// 真正卡住人的是这个代理，让用户传完 40MB 才收到拒绝等于白传一趟。
	doc["maxAttachmentBytes"] = p.opts.MaxBlob
	p.mu.Lock()
	p.evictLocked()
	p.sess[key] = s
	p.mu.Unlock()
	return s, nil
}

// evictLocked 清掉过期项，避免缓存随账号数无界增长。调用方必须持锁。
func (p *Proxy) evictLocked() {
	now := time.Now()
	for k, s := range p.sess {
		if now.After(s.expiresAt) {
			delete(p.sess, k)
		}
	}
}

func hash(cred string) string {
	sum := sha256.Sum256([]byte(cred))
	return hex.EncodeToString(sum[:])
}

// toTemplateOn 把 session 文档里的一个 URL 收敛成「配置的 base + 它自己的 path/query」。
// 上游给的主机名与 scheme 一概不用（实测 apiUrl 是绝对地址，带 Stalwart 自己配置的 hostname）；
// 解析不出来、不是 http(s)、或没有 path 的返回空串，由调用方判失败。
// 这样代理既不会让上游决定我们连哪台机器，也不会因为对端 hostname 解析不到而瘫痪。
func toTemplateOn(base string, v any) string {
	raw, ok := v.(string)
	if !ok || raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || !strings.HasPrefix(u.Path, "/") {
		// 相对值（"jmap/"）会被拼成 base+jmap/ 这种畸形地址；宁可不转发。
		return ""
	}
	if u.Scheme != "" && u.Scheme != "http" && u.Scheme != "https" {
		return ""
	}
	out := strings.TrimRight(base, "/") + u.Path
	if u.RawQuery != "" {
		out += "?" + u.RawQuery
	}
	return out
}
