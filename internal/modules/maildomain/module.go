package maildomain

import (
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"nexemail/core"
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
	h := NewHandler(NewService(d.DB, WithLogger(d.Log)))
	r.GET("/maildomains", core.Perm("maildomain:list"), h.List)
	r.GET("/maildomains/:id", core.Perm("maildomain:list"), h.Get)
	r.POST("/maildomains", core.Perm("maildomain:edit"), audit("create"), h.Create)
	r.PUT("/maildomains/:id", core.Perm("maildomain:edit"), audit("update"), h.Update)
	r.DELETE("/maildomains/:id", core.Perm("maildomain:delete"), audit("delete"), h.Delete)
	r.DELETE("/maildomains", core.Perm("maildomain:delete"), audit("delete"), h.DeleteBatch)

	// DNS 体检是写操作（结果要落库），所以走 edit 权限并记审计。
	r.POST("/maildomains/:id/check", core.Perm("maildomain:edit"), audit("check"), h.Check)
}
