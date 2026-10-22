// Package mail 把 webmail 数据面接到框架上：JMAP 信封代理、blob 流式中转、本用户邮箱列表。
//
// 它不碰协议语义，也不碰 Stalwart 的 x: 管理对象（那在 internal/mail/stalwart，只允许管理面调用）。
package mail

import (
	"context"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/auth"
	"nexemail/core/middleware"
	"nexemail/core/response"
	"nexemail/internal/mail/jmap"
	"nexemail/internal/mail/settings"
	"nexemail/internal/modules/mailaccount"
)

// 数据面限流：一次 JMAP 调用是一个批处理请求，240/分钟对网页邮箱足够，又能挡住脚本刷取。
const (
	proxyRateLimit  = 240
	proxyRateWindow = time.Minute
)

// ErrNoMailbox 是该用户名下没有可用邮箱。**就用 jmap 里那一个值**：
// 代理要靠 errors.Is 认出这一种情况才能给出「你没绑定邮箱」这句可执行的话，
// 自己再 errors.New 一个同文案的变量会让两边永远对不上。
var ErrNoMailbox = jmap.ErrNoMailbox

// configSource 是代理需要的配置形状（实现见 internal/mail/settings）。
type configSource interface {
	StalwartURL() string
	Timeout() time.Duration
	MaxAttachmentBytes() int64
	IsBlockedExt(name string) bool
}

// accounts 是数据面用到的台账能力：凭据解析 + 该用户的邮箱列表 + 收件人补全。
// 一期不做多账号切换，所以一个批处理里出现的 accountId 必须同属一把凭据。
type accounts interface {
	CredentialFor(ctx context.Context, userID int64, stalwartAccountID string) (string, error)
	AccountsForUser(ctx context.Context, userID int64) ([]mailaccount.View, error)
	Recipients(ctx context.Context, keyword string, limit int) ([]mailaccount.Recipient, error)
}

// picker 让「进邮箱页」不必先知道 accountId：取该用户第一个**已开通**邮箱。
// 用 View.Provisioned 而不是只看 StalwartAccountId：实测凭据列是开通时才写入的，
// 只按账号 id 挑可能选出一把凭据都没有的行，session 直接 403，用户看到的是空白邮箱。
type picker struct{ svc accounts }

func (p picker) FirstAccountFor(ctx context.Context, userID int64) (string, error) {
	list, err := p.svc.AccountsForUser(ctx, userID)
	if err != nil {
		return "", err
	}
	for _, a := range list {
		if a.Provisioned {
			return a.StalwartAccountId, nil
		}
	}
	return "", ErrNoMailbox
}

func init() { core.RegisterBuiltin(module{}) }

type module struct{}

func (module) Name() string { return "mail" }

func (module) Seed(db *gorm.DB) error { return seedMenus(db) }

func (module) SeedOnStartup(db *gorm.DB) error { return seedMenus(db) }

// Register 注册 webmail 数据面路由（/api/v1 下，默认要求登录）。
func (module) Register(r *gin.RouterGroup, d *core.Deps) {
	// 配置读不出来不阻断注册：代理会以 503 明确失败，比整块功能消失更容易被发现。
	// 只在成功时赋值，避免把 (*settings.Config)(nil) 塞进接口后被判成非 nil。
	var cfg configSource
	if loaded, err := settings.Load(d.DB); err == nil && loaded != nil {
		cfg = loaded
	} else if err != nil {
		d.Log.Warn("mail: settings load failed", zap.Error(err))
	}
	if urlOf(cfg) == "" {
		d.Log.Warn("mail: 未配置 NEXADMIN_MAIL_URL，webmail 数据面将返回 503")
	}

	var svc accounts = mailaccount.NewService(d.DB)
	px := jmap.NewProxy(urlOf(cfg), svc, jmap.Options{
		Timeout: timeoutOf(cfg),
		MaxBlob: maxBlobOf(cfg),
		Blocked: blockedOf(cfg),
		Picker:  picker{svc},
	})
	h := jmap.NewHandler(px, d.Log)
	lim := middleware.RateLimit(d.Cache, d.Log, "mail-proxy", middleware.ByUser(), proxyRateLimit, proxyRateWindow)

	r.GET("/mail/session", core.Perm("mail:view"), lim, h.Session)
	// 代理不区分读写（JMAP 的 set 就在这个入口里），细粒度审计交给管理面与上游日志。
	r.POST("/mail/jmap", core.Perm("mail:use"), lim, h.Call)
	// 附件不挂 logmod 审计中间件：它把请求体原样存进 sys_oper_log（上限 8KB），
	// 等于把邮件附件内容抄进操作日志。元数据（名字/类型/字节数）由 handler 自己记。
	r.POST("/mail/blob/:accountId", core.Perm("mail:use"), lim, h.Upload)
	r.GET("/mail/blob/:accountId/:blobId", core.Perm("mail:view"), lim, h.Download)

	r.GET("/mail/accounts", core.Perm("mail:view"), lim, func(c *gin.Context) {
		cl := auth.ClaimsFrom(c)
		if cl == nil || cl.UserID == 0 {
			response.Fail(c, response.Unauthorized("error.unauthorized"))
			return
		}
		list, err := svc.AccountsForUser(c.Request.Context(), int64(cl.UserID))
		if err != nil {
			response.Fail(c, err)
			return
		}
		response.OK(c, list)
	})

	// 定时发送：草稿已存在邮件服务器，本服务只存任务并在到点提交。
	sched := newScheduledService(d.DB, d.Log, svc, px)
	sched.Start(d.OnClose)
	r.GET("/mail/scheduled", core.Perm("mail:use"), lim, sched.List)
	r.POST("/mail/scheduled", core.Perm("mail:use"), lim, scheduledAudit("create"), sched.Create)
	r.DELETE("/mail/scheduled/:id", core.Perm("mail:use"), lim, scheduledAudit("cancel"), sched.Cancel)

	// 稍后处理：移到 Snoozed 邮箱，到点移回收件箱；同样只改 Go/JMAP。
	snooze := newSnoozeService(d.DB, d.Log, svc, px)
	snooze.Start(d.OnClose)
	r.GET("/mail/snooze", core.Perm("mail:use"), lim, snooze.List)
	r.POST("/mail/snooze", core.Perm("mail:use"), lim, scheduledAudit("snooze"), snooze.Create)
	r.DELETE("/mail/snooze/:id", core.Perm("mail:use"), lim, scheduledAudit("unsnooze"), snooze.Cancel)

	// 企业通讯录：本地台账（Stalwart ContactCard/get 读不回邮箱/电话，不复用上游联系人）。
	contacts := newContactService(d.DB)
	r.GET("/mail/contacts", core.Perm("mail:use"), lim, contacts.List)
	r.POST("/mail/contacts", core.Perm("mail:use"), lim, scheduledAudit("contact-create"), contacts.Create)
	r.PUT("/mail/contacts/:id", core.Perm("mail:use"), lim, scheduledAudit("contact-update"), contacts.Update)
	r.DELETE("/mail/contacts/:id", core.Perm("mail:use"), lim, scheduledAudit("contact-delete"), contacts.Delete)

	// 收件人补全：走邮箱台账，不走后台用户表（GET /users 要 user:list，
	// 而「能把邮件发给同事」不该以「能翻后台用户」为前提）。只回显示名与地址。
	r.GET("/mail/recipients", core.Perm("mail:use"), lim, func(c *gin.Context) {
		limit, err := strconv.Atoi(c.DefaultQuery("limit", "20"))
		if err != nil || limit < 0 {
			limit = 0
		}
		list, err := svc.Recipients(c.Request.Context(), c.Query("keyword"), limit)
		if err != nil {
			response.Fail(c, err)
			return
		}
		response.OK(c, list)
	})
}

// 配置缺失时的兜底：URL 留空让代理明确报未配置，而不是 panic 或静默连到别处。
func urlOf(cfg configSource) string {
	if cfg == nil {
		return ""
	}
	return cfg.StalwartURL()
}

func timeoutOf(cfg configSource) time.Duration {
	if cfg == nil {
		return 30 * time.Second
	}
	return cfg.Timeout()
}

func maxBlobOf(cfg configSource) int64 {
	if cfg == nil {
		return 25 << 20
	}
	return cfg.MaxAttachmentBytes()
}

func blockedOf(cfg configSource) func(string) bool {
	if cfg == nil {
		return nil
	}
	return cfg.IsBlockedExt
}
