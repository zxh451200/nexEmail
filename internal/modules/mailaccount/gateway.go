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
// 只有开通与口令流程会用它；webmail 数据面（internal/mail/jmap）走的是用户自己的凭据，
// 管理密钥永远不会出现在那条路径上。
type Gateway interface {
	EnsureDomain(ctx context.Context, domain string) (domainID string, err error)
	EnsureAccount(ctx context.Context, domainID, email, displayName string) (accountID, principalID string, err error)
	CreateAppPassword(ctx context.Context, principalID, label string, expireDays int) (password, appPasswordID string, err error)
	RevokeAppPassword(ctx context.Context, appPasswordID string) error
	SetQuota(ctx context.Context, principalID string, quotaMB int) error
	SetAliases(ctx context.Context, principalID string, aliases []string) error
}

// Option 是 NewService 的注入项。
type Option func(*Service)

// WithGateway 注入 Stalwart 管理面。
func WithGateway(gw Gateway) Option { return func(s *Service) { s.gw = gw } }

// PrincipalSync 是目录同步（SCIM v2）需要的最小能力，实现见 internal/mail/scim。
// 抽成接口是为了能在测试里换成假件，而不是逼着单件起一个 HTTP 服务。
type PrincipalSync interface {
	Ready() bool
	SetActive(ctx context.Context, userName string, active bool) error
}

// WithPrincipalSync 注入目录同步客户端。
func WithPrincipalSync(ps PrincipalSync) Option { return func(s *Service) { s.ps = ps } }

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
const NotConfiguredMsg = "邮件服务未配置：请设置环境变量 NEXADMIN_MAIL_URL 与 NEXADMIN_MAIL_ADMIN_KEY"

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
func isClientErr(err error) bool {
	var e *response.Error
	if !errors.As(err, &e) {
		return false
	}
	return e.Status == 400 || e.Status == 404 || e.Status == 403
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
