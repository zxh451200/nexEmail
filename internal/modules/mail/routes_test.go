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

// 数据面这几条路由**不许挂操作日志审计中间件**：`POST /mail/jmap` 的请求体就是整封草稿
// （JMAP 的 set 全在这个入口里），`/mail/blob/*` 的请求体是附件原文，而 logmod 会把请求体
// 存进 `sys_oper_log`（上限 8KB）——挂上去等于把邮件正文抄进操作日志，直接违背
// 「我们侧零邮件正文副本」这条定案。module.go 里只有注释守着这件事，注释挡不住
// 「AGENTS.md 第 3 条说写操作路由要挂 logmod」这种好意的改动，所以钉在这里。
//
// 判定看的是**真实注册出来的处理链函数名**（gin 的 HandlerNames），不是源码里有没有 import：
// 这样将来谁在别的文件里给这几条路由补中间件也一样会红。
// 大小写敏感是故意的：限流那条叫 `middleware.RateLimit.func1`（小写 m），
// 而审计中间件叫 `...log.(*Service).Middleware.func1`（大写 M），用它就能区分两者。
// 要认两个名字，只认一个就是半瞎的闸：`...log.(*Service).Middleware.func1` 是 AGENTS.md
// 第 3 条教的写法（大小写敏感是故意的：限流那条叫 `middleware.RateLimit.func1`，小写 m）；
// 而 `mail.audit.func1` 是**本仓库两个兄弟模块实际在用的写法**（mailaccount 的
// `func audit(typ string)` 里包了一层 logmod）——只认 Middleware 恰好会漏掉这种最可能被
// 照抄过来的形式，所以先拿一次性探针把真注册出来的函数名打出来，再决定闸认什么。
// 未覆盖的一半：再起一个叫别的名字的 helper（既不含 Middleware 也不含 audit）这条看不见；
// 本闸只保证「按现成的两种写法挂审计」一定会红。
func TestDataPlaneRoutesCarryNoBodyLoggingMiddleware(t *testing.T) {
	chains := registerAndCapture(t)
	if len(chains) == 0 {
		t.Fatal("一条 /mail 数据面路由都没注册上，测试等于没跑")
	}
	// 只查会带正文的入口：session/accounts/recipients 的请求体是空的或只有查询词，
	// 抄进日志不构成本条要防的问题（真正会抄正文的是 jmap 与 blob）。
	bodyBearing := map[string]bool{"POST /mail/jmap": true, "POST /mail/blob/:accountId": true}
	bad := []string{}
	for key, names := range chains {
		methodPath := strings.ReplaceAll(key, "/api/v1", "")
		if !bodyBearing[methodPath] {
			continue
		}
		for _, n := range names {
			if strings.Contains(n, "Middleware") || strings.Contains(n, ".audit") {
				bad = append(bad, methodPath+" ← "+n)
			}
		}
	}
	if len(bad) > 0 {
		t.Fatalf("数据面入口挂了会记录请求体的审计中间件，邮件正文会被抄进 sys_oper_log：%v", bad)
	}
	t.Logf("带正文的数据面入口确认无审计中间件：%v", len(bodyBearing))
}
