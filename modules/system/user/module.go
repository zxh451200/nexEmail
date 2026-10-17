// Package user 是用户模块（按租户隔离）：用户 CRUD、导出、重置密码、解锁，
// 同时实现登录提供者 auth.Provider（登录/刷新/me/连续错误锁定）和初始化向导的建表、种子、超管创建。
package user

import (
	"sync/atomic"

	"github.com/gin-gonic/gin"

	"nexemail/core"
	"nexemail/core/job"
)

func init() { core.RegisterBuiltin(Module()) }

// Module 返回用户模块。模块本身就是 auth.Provider 与 setup 钩子的实现，core 会自动扫描到。
func Module() core.Module { return &module{} }

type module struct {
	deps atomic.Pointer[core.Deps] // Register 时保存，登录提供者用它取 DB / 缓存
}

func (*module) Name() string { return "user" }

// Register 注册路由。固定路径写在 /:id 之前。
func (m *module) Register(r *gin.RouterGroup, d *core.Deps) {
	m.deps.Store(d)
	m.registerOAuth(d.Public, d) // /auth/providers、/auth/oauth/*（第三方快捷登录）
	h := &handler{svc: &service{db: d.DB, cache: d.Cache}, log: d.Log}
	r.GET("/users", core.Perm("user:list"), h.list)
	r.GET("/users/export", core.Perm("user:export"), h.export)
	ah := &asyncHandler{svc: h.svc, syncLimit: syncLimitOf(d.Config.Export.SyncLimit)}
	job.Register(jobTypeUserExport, h.svc.exportJob) // 异步导出：处理器注册只需这一行
	r.GET("/users/export-plan", core.Perm("user:export"), ah.plan)
	r.POST("/users/export-async", core.Perm("user:export"), ah.create)
	r.GET("/users/import-template", core.Perm("user:import"), h.importTemplate)
	r.POST("/users/import", core.Perm("user:import"), h.importFile)
	r.DELETE("/users", core.Perm("user:delete"), h.removeMany)
	r.GET("/users/:id", core.Perm("user:list"), h.get)
	r.POST("/users", core.Perm("user:create"), h.create)
	r.PUT("/users/:id", core.Perm("user:update"), h.update)
	r.DELETE("/users/:id", core.Perm("user:delete"), h.remove)
	r.PUT("/users/:id/status", core.Perm("user:update"), h.setStatus)
	r.POST("/users/:id/reset-password", core.Perm("user:resetPwd"), h.resetPassword)
	r.POST("/users/:id/unlock", core.Perm("user:unlock"), h.unlock)
}
