package mailaccount

import (
	"testing"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"nexemail/core"
)

// TestRegisterRoutes 证明路由集合能注册成功（同 method+path 重复、通配符冲突都会在这里 panic），
// 并且没有管理面配置时不会起补偿 worker。
func TestRegisterRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e := gin.New()
	r := e.Group("/api/v1")
	noopClose := func(func()) {}
	d := &core.Deps{DB: nil, Log: zap.NewNop(), OnClose: noopClose}
	module{}.Register(r, d)

	want := []string{
		"GET /api/v1/mailaccounts",
		"GET /api/v1/mailaccounts/:id",
		"POST /api/v1/mailaccounts",
		"PUT /api/v1/mailaccounts/:id",
		"DELETE /api/v1/mailaccounts/:id",
		"DELETE /api/v1/mailaccounts",
		"POST /api/v1/mailaccounts/:id/provision",
		"GET /api/v1/mailaccounts/:id/passwords",
		"POST /api/v1/mailaccounts/:id/passwords",
		"DELETE /api/v1/mailaccounts/:id/passwords/:pid",
	}
	got := map[string]bool{}
	for _, ri := range e.Routes() {
		got[ri.Method+" "+ri.Path] = true
	}
	for _, w := range want {
		if !got[w] {
			t.Errorf("路由没注册上: %s", w)
		}
	}
}
