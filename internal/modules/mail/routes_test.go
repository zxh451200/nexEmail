package mail

// 数据面每条路由都必须带限流：`/mail/accounts` 就漏过一次（它是条 DB 查询，
// 而且脚本刷它没有任何代价）。这里不看「代码里写了 lim」，看**真实注册出来的处理链**，
// 所以新增一条路由忘了挂限流就会红。

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"
	gormlog "gorm.io/gorm/logger"

	"nexemail/core"
	"nexemail/core/auth"
	"nexemail/core/cache"
	"nexemail/core/config"
	"nexemail/pkg/idgen"
)

func testDeps(t *testing.T) *core.Deps {
	t.Helper()
	sqlDB, _, err := sqlmock.New()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	db, err := gorm.Open(mysql.New(mysql.Config{Conn: sqlDB, SkipInitializeWithVersion: true}),
		&gorm.Config{DisableAutomaticPing: true, SkipDefaultTransaction: true, Logger: gormlog.Discard})
	if err != nil {
		t.Fatal(err)
	}
	c, err := cache.New(config.Cache{Driver: "memory"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return &core.Deps{DB: db, Log: zap.NewNop(), Cache: c}
}

// registerAndCapture 用模块真实的 Register 装路由，并记录每条路由实际的处理链。
func registerAndCapture(t *testing.T) map[string][]string {
	t.Helper()
	gin.SetMode(gin.TestMode)
	chains := map[string][]string{}
	e := gin.New()
	grp := e.Group("/api/v1", func(c *gin.Context) {
		auth.SetClaims(c, &auth.Claims{UserID: idgen.ID(7), TenantID: idgen.ID(1), Super: true})
		chains[c.Request.Method+" "+c.FullPath()] = c.HandlerNames()
		c.Next()
	})
	module{}.Register(grp, testDeps(t))

	// 每个模板发一次请求把链录下来：参数填假值即可，我们要的是链，不是响应。
	for _, ri := range e.Routes() {
		if !strings.HasPrefix(ri.Path, "/api/v1/mail") {
			continue
		}
		path := ri.Path
		for {
			i := strings.IndexByte(path, ':')
			if i < 0 {
				break
			}
			end := strings.IndexByte(path[i:], '/')
			if end < 0 {
				path = path[:i] + "x"
			} else {
				path = path[:i] + "x" + path[i+end:]
			}
		}
		req := httptest.NewRequest(ri.Method, path, nil)
		e.ServeHTTP(httptest.NewRecorder(), req)
	}
	return chains
}

func TestDataPlaneRoutesAllCarryRateLimit(t *testing.T) {
	chains := registerAndCapture(t)
	if len(chains) == 0 {
		t.Fatal("一条 /mail 数据面路由都没注册上，测试等于没跑")
	}
	missing := []string{}
	for key, names := range chains {
		found := false
		for _, n := range names {
			if strings.Contains(n, "RateLimit") {
				found = true
				break
			}
		}
		if !found {
			missing = append(missing, key)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("这些数据面路由没挂限流：%v", missing)
	}
	t.Logf("已带限流的数据面路由 %d 条", len(chains))
}
