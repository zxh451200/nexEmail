package log

import (
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/auth"
)

func init() { core.RegisterBuiltin(module{}) }

// 日志模块：操作日志（sys_oper_log）与登录日志（sys_login_log）。
type module struct{}

func (module) Name() string { return "log" }

// Seed 种入演示日志（setup.Seeder）。
func (module) Seed(db *gorm.DB) error {
	if err := seedOper(db); err != nil {
		return err
	}
	return seedLogin(db)
}

// Register 注册路由，并设置全局 Default() 供其他模块写日志。
// 导出由前端用列表接口（pageSize 最大 5000）完成，所以 export 权限点只在页面按钮上使用。
func (module) Register(r *gin.RouterGroup, d *core.Deps) {
	svc := NewService(d.DB, d.Config.App.Timezone, d.Log)
	defaultSvc.Store(svc)
	h := &Handler{svc: svc}
	auth.RegisterPerm("operLog:export")
	auth.RegisterPerm("loginLog:export")

	r.GET("/oper-logs", core.Perm("operLog:list"), h.ListOper)
	r.DELETE("/oper-logs", core.Perm("operLog:delete"), h.DeleteOper)
	r.POST("/oper-logs/clean", core.Perm("operLog:delete"), h.CleanOper)

	r.GET("/login-logs", core.Perm("loginLog:list"), h.ListLogin)
	r.DELETE("/login-logs", core.Perm("loginLog:delete"), h.DeleteLogin)
}
