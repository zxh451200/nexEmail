package mailaccount

import (
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/middleware"
	"nexemail/internal/mail/settings"
	"nexemail/internal/mail/stalwart"
	syncworker "nexemail/internal/mail/sync"
)

// 管理面写操作限流（与数据面 internal/modules/mail 的 mail-proxy 相互独立计数）。
// 读路由不限流：后台列表/详情没有放大面，限了只会挡住正常运维。
const (
	// 普通增改删（含批量删、别名增删、「停用」走的 PUT）：人手操作远达不到这个频率。
	writeRateLimit = 60
	// 开通与签发口令：这两条会打上游 Stalwart 并动凭据，阈值更严。
	secretRateLimit = 10
	// 统一窗口，与 mail 模块的 proxyRateWindow 一致。
	writeRateWindow = time.Minute
)

// 限流 scope：进 cache key，必须全局唯一且能看出归属。
const (
	scopeWriteRate  = "mailaccount-write"
	scopeSecretRate = "mailaccount-secret"
)

// 与 internal/modules/modules.go 里的空导入配合：init 注册，main.go 不用再改。
func init() { core.RegisterBuiltin(module{}) }

type module struct{}

func (module) Name() string { return "mailaccount" }

// 建表不用写代码：migrations/business/<引擎>/002_mailaccount.sql 与 003_mail_more.sql
// 由框架迁移运行器在启动时自动执行（重启服务即可）。

// Seed 种入菜单与按钮权限（setup.Seeder，初始化向导 / init 时），幂等。
func (module) Seed(db *gorm.DB) error { return seedMenus(db) }

// SeedOnStartup 每次启动补齐缺失的菜单（setup.StartupSeeder）；已齐全时只有一次查询。
func (module) SeedOnStartup(db *gorm.DB) error { return seedMenus(db) }

// Register 注册路由（/api/v1 下，默认要求登录），权限码 mailaccount:list / mailaccount:edit / mailaccount:delete。
func (module) Register(r *gin.RouterGroup, d *core.Deps) {
	// 配置读不出来不阻断注册：开通接口会以 503 明确失败，比整块功能消失更容易被发现。
	cfg, err := settings.Load(d.DB)
	if err != nil {
		d.Log.Warn("mailaccount: 读取邮箱配置失败，改用默认值", zap.Error(err))
	}
	gw := stalwart.New(cfg).WithLogger(d.Log)
	svc := NewService(d.DB, WithGateway(gw), WithSettings(cfg), WithLogger(d.Log))
	h := NewHandler(svc)

	// 目录同步：用户停用/删除 → 邮箱随之停用（不删号）。
	installDirectorySync(d, svc)

	// 限流放在 Perm 之后、audit 之前：按登录用户计数，被挡掉的请求不再写操作日志。
	// d.Cache 为 nil 时框架会返回直通中间件，所以没配缓存也不会 500。
	writeLim := middleware.RateLimit(d.Cache, d.Log, scopeWriteRate, middleware.ByUser(), writeRateLimit, writeRateWindow)
	secretLim := middleware.RateLimit(d.Cache, d.Log, scopeSecretRate, middleware.ByUser(), secretRateLimit, writeRateWindow)

	r.GET("/mailaccounts", core.Perm("mailaccount:list"), h.List)
	r.GET("/mailaccounts/:id", core.Perm("mailaccount:list"), h.Get)
	r.POST("/mailaccounts", core.Perm("mailaccount:edit"), writeLim, audit("create"), h.Create)
	r.PUT("/mailaccounts/:id", core.Perm("mailaccount:edit"), writeLim, audit("update"), h.Update)
	r.DELETE("/mailaccounts/:id", core.Perm("mailaccount:delete"), writeLim, audit("delete"), h.Delete)
	r.DELETE("/mailaccounts", core.Perm("mailaccount:delete"), writeLim, audit("delete"), h.DeleteBatch)

	// 开通与口令：权限都是 mailaccount:edit；除签发接口外都挂审计（原因见下）。
	// 这两条往外打并动凭据，用更严的 secret scope。
	r.POST("/mailaccounts/:id/provision", core.Perm("mailaccount:edit"), secretLim, audit("provision"), h.Provision)
	r.GET("/mailaccounts/:id/passwords", core.Perm("mailaccount:edit"), h.ListPasswords)
	// 签发口令这一条故意不挂审计：log 中间件会原样留存响应体（modules/log/middleware.go 的 bodyTap），
	// 而这条接口的响应里有一次性明文口令。签发轨迹由 mail_sync_log（kind=app_password，只记 id）留痕。
	r.POST("/mailaccounts/:id/passwords", core.Perm("mailaccount:edit"), secretLim, h.IssuePassword)
	r.DELETE("/mailaccounts/:id/passwords/:pid", core.Perm("mailaccount:edit"), writeLim, audit("delete"), h.RevokePassword)

	// 别名：读用 list 权限，写用 edit 并记审计（这些改动会影响真实收信路径）。
	r.GET("/mailaccounts/:id/aliases", core.Perm("mailaccount:list"), h.ListAliases)
	r.POST("/mailaccounts/:id/aliases", core.Perm("mailaccount:edit"), writeLim, audit("alias"), h.AddAlias)
	r.DELETE("/mailaccounts/:id/aliases/:aid", core.Perm("mailaccount:edit"), writeLim, audit("alias"), h.DeleteAlias)

	// 失败补偿：ticker + DB 抢占（框架 core/job 没有 cron 且 runner 依赖 exportcenter，不承载正确性）。
	// 依赖管理面配置齐备；没配 Stalwart 时不起循环，避免把 failed 记录刷到上限。
	if cfg.Ready() {
		syncworker.Start(d.DB, d.Log, svc.RetryFromLog, d.OnClose)
	} else {
		d.Log.Warn("mailaccount: 未配置邮件服务，补偿 worker 不启动", zap.String("reason", NotConfiguredMsg))
	}
}
