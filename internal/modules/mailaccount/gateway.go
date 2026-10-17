package mailaccount

import (
	"context"
	"errors"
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
		return nil, response.Unavailable("error.unavailable").WithMsg("邮件服务未接入：缺少 Stalwart 管理面客户端")
	}
	if s.cfg == nil || !s.cfg.Ready() {
		return nil, response.Unavailable("error.unavailable").WithMsg(NotConfiguredMsg)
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

// upstreamErr 把上游错误压成 503：文本只含 title/detail 一类信息（stalwart.Error 已保证不含密钥与响应体）。
func upstreamErr(err error) error {
	return response.Unavailable("error.unavailable").WithMsg("邮件服务返回错误：" + clipText(err.Error()))
}

// safeDetail 生成 mail_sync_log.detail：截断 + 把已知敏感串（刚生成的明文口令）替换成 ***。
// 属于纵深防御：正常流程里上游错误本来就不含这些串。
func safeDetail(err error, secrets ...string) string {
	if err == nil {
		return ""
	}
	s := clipText(err.Error())
	for _, sec := range secrets {
		if sec != "" && len(sec) >= 4 {
			s = strings.ReplaceAll(s, sec, "***")
		}
	}
	return s
}

// isClientErr 判断是不是「不值得记台账」的调用方错误（400 / 404），避免坏 ID 刷满补偿队列。
// isClientErr 判断是不是「不值得记台账」的调用方错误（400 / 403 / 404 / 409），
// 避免坏 ID 或重复点击把补偿队列刷满：409 在这里只可能是本地语义冲突
// （已开通、别名已存在），补偿重放它一万次也不会变成成功。
// 上游自己返回的冲突一律被 upstreamErr 包成 503，不会被这一条吞掉。
func isClientErr(err error) bool {
	var e *response.Error
	if !errors.As(err, &e) {
		return false
	}
	return e.Status == 400 || e.Status == 404 || e.Status == 403 || e.Status == 409
}

func clipText(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 500 {
		return s[:500] + "…"
	}
	return s
}

func orDefault(v, def string) string {
	if strings.TrimSpace(v) == "" {
		return def
	}
	return strings.TrimSpace(v)
}
