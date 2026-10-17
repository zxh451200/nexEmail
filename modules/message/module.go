package message

// 站内消息模块：消息中心、分类、已读未读、铃铛红点、全部已读、SSE 实时推送。
// 一条消息一个收件人；用户只能读、改、删自己的消息，所有查询强制带当前用户条件。

import (
	"context"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core"
	"nexemail/core/auth"
	"nexemail/core/tenant"
	"nexemail/modules/internal/session"
	"nexemail/modules/notice"
)

func init() { core.RegisterBuiltin(module{}) }

type module struct{}

func (module) Name() string { return "message" }

// Seed 种入演示消息（setup.Seeder）。
func (module) Seed(db *gorm.DB) error { return seed(db) }

// Register 注册路由。消息只读写“自己的”数据，登录即可，不挂权限点；
// message:list 仅登记给菜单/角色模块展示（消息中心页面入口用）。
func (module) Register(r *gin.RouterGroup, d *core.Deps) {
	auth.RegisterPerm("message:list")
	svc := NewService(d.DB, notice.NewService(d.DB))
	h := NewHandler(svc)
	g := r.Group("", session.Middleware(session.Shared(d.Cache, d.Config.Auth.RefreshTTL)))

	g.GET("/messages", h.List)
	g.GET("/messages/unread-count", h.UnreadCount)
	g.GET("/messages/stream", h.Stream)
	g.PUT("/messages/read-all", h.ReadAll)
	g.PUT("/messages/:id/read", h.MarkRead)
	g.DELETE("/messages/:id", h.Delete)

	go cleanupLoop(d.DB, d.Log, d.Config.Message.RetentionDays)
}

// cleanupLoop 每天清理一次超过保留期的已读消息（message.retention_days，<=0 表示不清理）。
// 模块没有关闭钩子，goroutine 随进程退出。
func cleanupLoop(db *gorm.DB, log *zap.Logger, days int) {
	if days <= 0 {
		return
	}
	run := func() {
		ctx := tenant.Skip(context.Background())
		cutoff := time.Now().UTC().AddDate(0, 0, -days)
		res := db.WithContext(ctx).Where("read_at IS NOT NULL AND read_at < ?", cutoff).Delete(&Message{})
		if res.Error != nil {
			log.Warn("message: cleanup failed", zap.Error(res.Error))
		}
	}
	run()
	for range time.Tick(24 * time.Hour) {
		run()
	}
}
