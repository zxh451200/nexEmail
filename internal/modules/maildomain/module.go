package maildomain

import (
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/middleware"
	"nexemail/internal/mail/settings"
	"nexemail/internal/mail/stalwart"
)

// 管理面写操作限流（scope 与 mailaccount 各自独立，互不占额度）。
// 读路由不限流：后台列表/详情没有放大面。
const (
	writeRateLimit  = 60          // 增改删：正常运维用不到这个频率
	checkRateLimit  = 5           // DNS 体检：每条要向外部查 7 类记录，放大面最明显
	writeRateWindow = time.Minute // 与 mail / mailaccount 的窗口保持一致
)

// 限流 scope：进 cache key，必须全局唯一且能看出归属。
const (
	scopeWriteRate = "maildomain-write"
	scopeCheckRate = "maildomain-dns-check"
)

// 与 internal/modules/modules.go 里的空导入配合：init 注册，main.go 不用再改。
func init() { core.RegisterBuiltin(module{}) }

type module struct{}

func (module) Name() string { return "maildomain" }

// 建表不用写代码：migrations/business/<引擎>/001_maildomain.sql 由框架迁移运行器在启动时自动执行（重启服务即可）。

// Seed 种入菜单与按钮权限（setup.Seeder，初始化向导 / init 时），幂等。
func (module) Seed(db *gorm.DB) error { return seedMenus(db) }

// SeedOnStartup 每次启动补齐缺失的菜单（setup.StartupSeeder）；已齐全时只有一次查询。
func (module) SeedOnStartup(db *gorm.DB) error { return seedMenus(db) }

// Register 注册路由（/api/v1 下，默认要求登录），权限码 maildomain:list / maildomain:edit / maildomain:delete。
func (module) Register(r *gin.RouterGroup, d *core.Deps) {
	// 配好了管理面就让体检自己解析 DKIM selector（实测 dnsZoneFile 里就是权威答案，
	// 不该让管理员去 WebAdmin 手抄）；没配也不报错，退回人工填写的 selector。
	opts := []Option{WithLogger(d.Log)}
	cfg, cfgErr := settings.Load(d.DB)
	switch {
	case cfgErr != nil:
		d.Log.Warn("maildomain: 读取邮箱配置失败，DKIM selector 只能按人工填写查", zap.Error(cfgErr))
	case cfg == nil:
		// 没读到配置：出口 IP 与上游记录都拿不到，体检照常跑其余项。
	default:
		// 出口 IP 与「管理面是否配齐」无关：只要部署给了，PTR 这项就该真去反查。
		if ip := cfg.ServerIP; ip != "" {
			opts = append(opts, WithServerIP(ip))
		}
		if cfg.Ready() {
			opts = append(opts, WithZoneRecords(stalwart.New(cfg)))
		}
	}
	h := NewHandler(NewService(d.DB, opts...))

	// 限流放在 Perm 之后、audit 之前：按登录用户计数，被挡掉的请求不再写操作日志。
	// d.Cache 为 nil 时框架返回直通中间件，所以测试或未配缓存时不会 500。
	writeLim := middleware.RateLimit(d.Cache, d.Log, scopeWriteRate, middleware.ByUser(), writeRateLimit, writeRateWindow)
	// DNS 体检单独一个 scope：它打的是外部解析器，不能被同用户的增改删额度影响，
	// 也不能蹭进写操作额度里被刷（5 次/分钟就够人工点几次「体检」了）。
	checkLim := middleware.RateLimit(d.Cache, d.Log, scopeCheckRate, middleware.ByUser(), checkRateLimit, writeRateWindow)

	r.GET("/maildomains", core.Perm("maildomain:list"), h.List)
	r.GET("/maildomains/:id", core.Perm("maildomain:list"), h.Get)
	r.POST("/maildomains", core.Perm("maildomain:edit"), writeLim, audit("create"), h.Create)
	r.PUT("/maildomains/:id", core.Perm("maildomain:edit"), writeLim, audit("update"), h.Update)
	r.DELETE("/maildomains/:id", core.Perm("maildomain:delete"), writeLim, audit("delete"), h.Delete)
	r.DELETE("/maildomains", core.Perm("maildomain:delete"), writeLim, audit("delete"), h.DeleteBatch)

	// DNS 体检是写操作（结果要落库），所以走 edit 权限并记审计。
	r.POST("/maildomains/:id/check", core.Perm("maildomain:edit"), checkLim, audit("check"), h.Check)
}
