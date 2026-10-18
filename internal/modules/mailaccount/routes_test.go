package mailaccount

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"nexemail/core"
	"nexemail/core/auth"
	"nexemail/core/cache"
	"nexemail/core/config"
	"nexemail/core/middleware"
	"nexemail/pkg/idgen"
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

// memCache 与框架 core/middleware/ratelimit_test.go 的构造方式一致：driver=memory 的进程内缓存。
func memCache(t *testing.T) cache.Cache {
	t.Helper()
	c, err := cache.New(config.Cache{Driver: "memory"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

// asSuper 注入超管载荷（复用 cred_test.go 的 testUserID）：
// Super=true 让 core.Perm 直接放行，既不查库也不依赖 auth.Default，
// 同时给 middleware.ByUser() 一个稳定的计数 key。
func asSuper() gin.HandlerFunc {
	return func(c *gin.Context) {
		auth.SetClaims(c, &auth.Claims{UserID: idgen.ID(testUserID), Super: true})
		c.Next()
	}
}

// newTestEngine 用模块真实的 Register 装配路由，并记录每条路由（method + 路由模板）的完整处理链。
// 记录中间件排在最前，此时 gin 已把该路由的整条链放进 context，
// 所以 c.HandlerNames() 能看到全部 handler（含限流闭包）。
func newTestEngine(t *testing.T, c cache.Cache) (*gin.Engine, map[string][]string) {
	t.Helper()
	chains := map[string][]string{}
	e := gin.New()
	// 静默 recovery：台账读的 handler 拿到 nil DB 会 panic（本测试没有库），
	// 这里把它压成 500 且不往 stderr 刷栈——限流在 handler 之前，断言只看 429。
	e.Use(gin.CustomRecoveryWithWriter(io.Discard, func(c *gin.Context, recovered any) {
		c.AbortWithStatus(http.StatusInternalServerError)
	}))
	r := e.Group("/api/v1", asSuper(), func(ctx *gin.Context) {
		chains[ctx.Request.Method+" "+ctx.FullPath()] = ctx.HandlerNames()
		ctx.Next()
	})
	module{}.Register(r, &core.Deps{DB: nil, Cache: c, Log: zap.NewNop(), OnClose: func(func()) {}})
	return e, chains
}

// hasRateLimit 判定处理链里是否挂了框架的限流中间件（core/middleware.RateLimit 返回的闭包）。
func hasRateLimit(chain []string) bool {
	for _, n := range chain {
		if strings.Contains(n, "middleware.RateLimit.func") {
			return true
		}
	}
	return false
}

// hit 发一条不带请求体的写请求：所有 handler 都在参数/请求体绑定处 400 返回，
// 因此限流路径可在完全没有数据库的情况下被测到（限流在 handler 之前，计数照样累加）。
func hit(e *gin.Engine, method, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.RemoteAddr = "10.0.0.1:1234"
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)
	return w
}

// isTooMany 按 core/middleware.TooManyRequests 的实际行为断言：
// HTTP 429 + Retry-After（至少 1 秒）+ 响应体 code=429（core/response.Body）。
func isTooMany(t *testing.T, w *httptest.ResponseRecorder) bool {
	t.Helper()
	if w.Code != http.StatusTooManyRequests {
		return false
	}
	secs, err := strconv.Atoi(w.Header().Get("Retry-After"))
	if err != nil || secs < 1 {
		t.Fatalf("429 必须带 Retry-After>=1 秒，实际 %q", w.Header().Get("Retry-After"))
	}
	var body struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("限流响应体应是 JSON: %v (%s)", err, w.Body.String())
	}
	if body.Code != http.StatusTooManyRequests {
		t.Fatalf("限流响应体 code 应为 429，实际 %d (%s)", body.Code, w.Body.String())
	}
	return true
}

// routeCase 是一条路由。template 用来查处理链（gin 给的是路由模板），path 是实际请求路径
// （id 故意写非法值，handler 在参数/请求体绑定处就 400 返回，绝不进数据库）。
type routeCase struct {
	name     string
	method   string
	template string
	path     string
	limited  bool // 该路由是否应当挂限流：写操作 true，台账读 false
}

var (
	writeCases = []routeCase{
		{"create", http.MethodPost, "POST /api/v1/mailaccounts", "/api/v1/mailaccounts", true},
		{"update", http.MethodPut, "PUT /api/v1/mailaccounts/:id", "/api/v1/mailaccounts/bad", true},
		{"delete", http.MethodDelete, "DELETE /api/v1/mailaccounts/:id", "/api/v1/mailaccounts/bad", true},
		{"deleteBatch", http.MethodDelete, "DELETE /api/v1/mailaccounts", "/api/v1/mailaccounts", true},
		{"provision", http.MethodPost, "POST /api/v1/mailaccounts/:id/provision", "/api/v1/mailaccounts/bad/provision", true},
		{"issuePassword", http.MethodPost, "POST /api/v1/mailaccounts/:id/passwords", "/api/v1/mailaccounts/bad/passwords", true},
		{"revokePassword", http.MethodDelete, "DELETE /api/v1/mailaccounts/:id/passwords/:pid", "/api/v1/mailaccounts/bad/passwords/bad", true},
		{"addAlias", http.MethodPost, "POST /api/v1/mailaccounts/:id/aliases", "/api/v1/mailaccounts/bad/aliases", true},
		{"deleteAlias", http.MethodDelete, "DELETE /api/v1/mailaccounts/:id/aliases/:aid", "/api/v1/mailaccounts/bad/aliases/bad", true},
	}
	readCases = []routeCase{
		{"list", http.MethodGet, "GET /api/v1/mailaccounts", "/api/v1/mailaccounts", false},
		{"get", http.MethodGet, "GET /api/v1/mailaccounts/:id", "/api/v1/mailaccounts/bad", false},
		{"listPasswords", http.MethodGet, "GET /api/v1/mailaccounts/:id/passwords", "/api/v1/mailaccounts/bad/passwords", false},
		{"listAliases", http.MethodGet, "GET /api/v1/mailaccounts/:id/aliases", "/api/v1/mailaccounts/bad/aliases", false},
	}
)

// TestWriteRoutesCarryRateLimit 静态闸：每条写路由的处理链里必须有框架的限流中间件，GET 必须没有。
// 把任意一条写路由上的限流摘掉，这里立刻变红；给 GET 误挂限流也会红。
func TestWriteRoutesCarryRateLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e, chains := newTestEngine(t, memCache(t))

	for _, tc := range append(append([]routeCase{}, writeCases...), readCases...) {
		hit(e, tc.method, tc.path) // 先走一次，处理链才会被记录下来
		limit := hasRateLimit(chains[tc.template])
		if tc.limited != limit {
			t.Errorf("%s 限流挂载不符合预期（期望 %v，实际 %v）: chain=%v", tc.name, tc.limited, limit, chains[tc.template])
		}
	}
}

// TestWriteRoutesRejectOverLimit 动态闸：真的按阈值发满 +1 次，最后一次必须回 429。
// 每条用例用独立引擎与缓存，因此同时锁住两个 scope 各自的上限（60 与 10）。
func TestWriteRoutesRejectOverLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	secrets := map[string]bool{"provision": true, "issuePassword": true}
	for _, tc := range writeCases {
		limit := writeRateLimit
		if secrets[tc.name] {
			limit = secretRateLimit
		}
		t.Run(tc.name, func(t *testing.T) {
			e, _ := newTestEngine(t, memCache(t))
			for i := 1; i <= limit; i++ {
				if w := hit(e, tc.method, tc.path); isTooMany(t, w) {
					t.Fatalf("阈值 %d 内第 %d 次就被限流了（挂错 scope 或阈值偏小）", limit, i)
				}
			}
			w := hit(e, tc.method, tc.path)
			if !isTooMany(t, w) {
				t.Fatalf("超过阈值 %d 次后仍放行，这条写路由没有限流（状态 %d，响应 %s）",
					limit, w.Code, w.Body.String())
			}
		})
	}
}

// TestReadRoutesAreNotRateLimited 台账读不限流：即便两个写 scope 的额度都已被打满，GET 也必须放行。
func TestReadRoutesAreNotRateLimited(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e, _ := newTestEngine(t, memCache(t))

	// 分别把 secret scope（开通）与 write scope（新增）撞到超限，确认限流确实已生效。
	for i := 0; i < secretRateLimit+1; i++ {
		hit(e, http.MethodPost, "/api/v1/mailaccounts/bad/provision")
	}
	for i := 0; i < writeRateLimit+1; i++ {
		hit(e, http.MethodPost, "/api/v1/mailaccounts")
	}
	if w := hit(e, http.MethodPost, "/api/v1/mailaccounts/bad/provision"); !isTooMany(t, w) {
		t.Fatal("前置条件不成立：secret scope 没被打满")
	}
	for _, tc := range readCases {
		if w := hit(e, tc.method, tc.path); isTooMany(t, w) {
			t.Errorf("读路由被限流了（不该）: %s", tc.template)
		}
	}
	// 批量删与单条删共用 write scope：新增已打满，这里第一次就必须被挡（证明同 scope 共享额度）。
	if w := hit(e, http.MethodDelete, "/api/v1/mailaccounts"); !isTooMany(t, w) {
		t.Fatal("write scope 内不同路由应共享额度，批量删第一次就该被限流")
	}
}

// TestRateLimitScopeIsolation 证明两个 scope 各自独立计数：
// 打满 secret（开通/签发）不影响普通增改删。若 provision 被挂到了 write scope，
// 或两个限流复用了同一个 scope 名，这里会红。
func TestRateLimitScopeIsolation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e, _ := newTestEngine(t, memCache(t))

	for i := 0; i < secretRateLimit; i++ {
		if w := hit(e, http.MethodPost, "/api/v1/mailaccounts/bad/provision"); isTooMany(t, w) {
			t.Fatalf("预置 secret 额度阶段就被限流: 第 %d 次", i+1)
		}
	}
	if w := hit(e, http.MethodPost, "/api/v1/mailaccounts/bad/provision"); !isTooMany(t, w) {
		t.Fatal("secret scope 打满后 provision 仍放行")
	}
	if w := hit(e, http.MethodPost, "/api/v1/mailaccounts"); isTooMany(t, w) {
		t.Fatal("普通增改删被 secret scope 连带限流，说明两类路由共用了 scope")
	}
}

// TestRateLimitGateHasTeeth 是负例，证明上面这套断言真的有牙而不是恒真：
// 第一步把限流阈值设成 1、连发两次，第二次必须正好是 429（若断言恒真或写法有问题，这里就抓不住）；
// 第二步用同一个 cache、同一个 scope 名撞模块真实注册的 provision 路由，
// 计数补满后第一次请求必须是 429 —— 把路由上的 secretLim 摘掉，第二段立刻变红。
func TestRateLimitGateHasTeeth(t *testing.T) {
	gin.SetMode(gin.TestMode)
	c := memCache(t)

	// 1) 阈值=1 的探针：与模块同 scope、同 ByUser key，独立路径不与管理面路由冲突。
	probe := gin.New()
	probe.Use(asSuper())
	probe.POST("/probe", middleware.RateLimit(c, zap.NewNop(), scopeSecretRate,
		middleware.ByUser(), 1, writeRateWindow), func(ctx *gin.Context) { ctx.Status(http.StatusOK) })
	if w := hit(probe, http.MethodPost, "/probe"); w.Code != http.StatusOK {
		t.Fatalf("阈值 1 的第一次请求应放行，实际 %d（探针本身写错了，下面的断言不可信）", w.Code)
	}
	if w := hit(probe, http.MethodPost, "/probe"); !isTooMany(t, w) {
		t.Fatalf("阈值 1 的第二次请求必须被限流，实际 %d（这套 429 断言恒真，抓不到漏挂限流）", w.Code)
	}

	// 2) 计数已经落在 scopeSecretRate + 该用户 key 上（探针消耗了 2 次）。
	//    模块路由的上限是 secretRateLimit，补满后第一个请求必须被这条路由自己的限流挡住。
	e, chains := newTestEngine(t, c)
	for i := 0; i < secretRateLimit-2; i++ {
		if w := hit(e, http.MethodPost, "/api/v1/mailaccounts/bad/provision"); isTooMany(t, w) {
			t.Fatalf("补满额度阶段被提前限流: 第 %d 次", i+1)
		}
	}
	w := hit(e, http.MethodPost, "/api/v1/mailaccounts/bad/provision")
	if !isTooMany(t, w) {
		t.Fatalf("provision 计数达到阈值 %d 后仍返回 %d，说明这条路由没挂 scope %q 的限流中间件（处理链 %v）",
			secretRateLimit, w.Code, scopeSecretRate, chains["POST /api/v1/mailaccounts/:id/provision"])
	}
}
