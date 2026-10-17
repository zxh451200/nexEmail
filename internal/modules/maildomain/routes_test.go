package maildomain

import (
	"testing"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"nexemail/core"
)

// TestRegisterRoutes 注册体检路由并确认没有路径冲突。
func TestRegisterRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e := gin.New()
	r := e.Group("/api/v1")
	noopClose := func(func()) {}
	module{}.Register(r, &core.Deps{DB: nil, Log: zap.NewNop(), OnClose: noopClose})
	var found bool
	for _, ri := range e.Routes() {
		if ri.Method == "POST" && ri.Path == "/api/v1/maildomains/:id/check" {
			found = true
		}
	}
	if !found {
		t.Fatal("POST /maildomains/:id/check 没注册上")
	}
}
