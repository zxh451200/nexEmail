package core

import (
	"github.com/gin-gonic/gin"

	"nexemail/core/response"
)

// registerHealth 注册 /healthz（不在 /api/v1 下，供负载均衡和容器探针使用）。
// pingDB 为 nil（未初始化模式）时只报告进程存活。
func registerHealth(e *gin.Engine, pingDB func() error) {
	e.GET("/healthz", func(c *gin.Context) {
		if pingDB != nil {
			if err := pingDB(); err != nil {
				response.Fail(c, response.Unavailable("error.internal").Wrap(err))
				return
			}
		}
		response.OK(c, gin.H{"status": "ok"})
	})
}
