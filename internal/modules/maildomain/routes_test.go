package maildomain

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

// testUserID 是注入的超管用户 ID：Super=true 让 core.Perm 直接放行（不查库、不依赖 auth.Default），
// 同时给 middleware.ByUser() 一个稳定 key，限流计数才有归属。
const testUserID = 777001

// TestRegisterRoutes 注册体检路由并确认没有路径冲突。
// 同 method+path 重复、:id 与静态段冲突都会在这里 panic。
func TestRegisterRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e := gin.New()
	r := e.Group("/api/v1")
	noopClose := func(func()) {}
	// Cache 为 nil：框架的 RateLimit 返回直通中间件，装配阶段不应 panic 也不应打外部服务。
	module{}.Register(r, &core.Deps{DB: nil, Log: zap.NewNop(), OnClose: noopClose})

	want := []string{
		"GET /api/v1/maildomains",
		"GET /api/v1/maildomains/:id",
		"POST /api/v1/maildomains",
		"PUT /api/v1/maildomains/:id",
		"DELETE /api/v1/maildomains/:id",
		"DELETE /api/v1/maildomains",
		"POST /api/v1/maildomains/:id/check",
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

// asSuper 注入超管载荷：见 testUserID 的说明。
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
	// 静默 recovery：读路由的 handler 拿到 nil DB 会 panic（本测试没有库），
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

// hit 发一条不带请求体的请求：写路由的 handler 都在参数/请求体绑定处 400 返回，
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

// saturate 在同一个 cache 上，用「同 scope、同 ByUser key、独立路径」的探针把窗口计数推到 n 次。
// Limiter.Hit 每次请求都会先计数再判断，所以探针的阈值写 1 也能推到任意次数；
// 探针走的是测试自己的路径，绝不进入模块 handler（体检那条尤其重要：一次外部 DNS 查询都不会发生）。
func saturate(t *testing.T, c cache.Cache, scope string, n int) {
	t.Helper()
	probe := gin.New()
	probe.Use(asSuper())
	probe.GET("/probe", middleware.RateLimit(c, zap.NewNop(), scope, middleware.ByUser(), 1, writeRateWindow),
		func(ctx *gin.Context) { ctx.Status(http.StatusOK) })
	for i := 0; i < n; i++ {
		w := hit(probe, http.MethodGet, "/probe")
		if i == 0 {
			// 探针阈值是 1：第一次计数落在 1，应当放行；此后每次只计数并回 429。
			if w.Code != http.StatusOK {
				t.Fatalf("预置计数第 1 次应放行（计数器从 0 开始），实际 %d", w.Code)
			}
			continue
		}
		if w.Code != http.StatusTooManyRequests {
			t.Fatalf("预置计数第 %d 次未按探针阈值(1)限流，计数器不可信", i+1)
		}
	}
}

// routeCase 是一条路由。template 用来查处理链（gin 给的是路由模板），path 是实际请求路径。
// id 一律写非法值：handler 在 paramID/请求体绑定处就 400 返回，既不碰数据库，也不查 DNS。
type routeCase struct {
	name     string
	method   string
	template string
	path     string
	limited  bool // 该路由是否应当挂限流：写操作与体检 true，列表/详情 false
}

var (
	// writeCases 挂 maildomain-write scope（增改删共用一个额度）。
	writeCases = []routeCase{
		{"create", http.MethodPost, "POST /api/v1/maildomains", "/api/v1/maildomains", true},
		{"update", http.MethodPut, "PUT /api/v1/maildomains/:id", "/api/v1/maildomains/bad", true},
		{"delete", http.MethodDelete, "DELETE /api/v1/maildomains/:id", "/api/v1/maildomains/bad", true},
		{"deleteBatch", http.MethodDelete, "DELETE /api/v1/maildomains", "/api/v1/maildomains", true},
	}
	// checkCase 挂 maildomain-dns-check scope：每条体检要向外查 7 类记录，是最需要独立计数的放大面。
	checkCase = routeCase{"check", http.MethodPost, "POST /api/v1/maildomains/:id/check", "/api/v1/maildomains/bad/check", true}
	// readCases 不限流：后台列表/详情没有放大面。
	readCases = []routeCase{
		{"list", http.MethodGet, "GET /api/v1/maildomains", "/api/v1/maildomains", false},
		{"get", http.MethodGet, "GET /api/v1/maildomains/:id", "/api/v1/maildomains/bad", false},
	}
)

func allCases() []routeCase {
	out := append([]routeCase{}, writeCases...)
	out = append(out, checkCase)
	return append(out, readCases...)
}

// TestWriteRoutesCarryRateLimit 静态闸：每条写路由与体检路由的处理链里必须有框架的限流中间件，GET 必须没有。
// 把任意一条写路由（含 DNS 那条）上的限流摘掉，这里立刻变红；给 GET 误挂限流也会红。
func TestWriteRoutesCarryRateLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e, chains := newTestEngine(t, memCache(t))

	for _, tc := range allCases() {
		hit(e, tc.method, tc.path) // 先走一次，处理链才会被记录下来
		limit := hasRateLimit(chains[tc.template])
		if tc.limited != limit {
			t.Errorf("%s 限流挂载不符合预期（期望 %v，实际 %v）: chain=%v", tc.name, tc.limited, limit, chains[tc.template])
		}
	}
}

// TestWriteRoutesRejectOverLimit 动态闸：增改删每条都真按 writeRateLimit 发满 +1 次，最后一次必须回 429。
// 每条用例用独立引擎与缓存，所以锁住的是 scope 本身的上限，而不是某条路由的巧合。
func TestWriteRoutesRejectOverLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range writeCases {
		t.Run(tc.name, func(t *testing.T) {
			e, _ := newTestEngine(t, memCache(t))
			for i := 1; i <= writeRateLimit; i++ {
				if w := hit(e, tc.method, tc.path); isTooMany(t, w) {
					t.Fatalf("阈值 %d 内第 %d 次就被限流了（挂错 scope 或阈值偏小）", writeRateLimit, i)
				}
			}
			w := hit(e, tc.method, tc.path)
			if !isTooMany(t, w) {
				t.Fatalf("超过阈值 %d 次后仍放行，这条写路由没有限流（状态 %d，响应 %s）",
					writeRateLimit, w.Code, w.Body.String())
			}
		})
	}
}

// TestCheckRouteRejectsOverLimit DNS 体检的超限闸，且一次外部查询都不发起：
// 先用同 scope 的探针把 maildomain-dns-check 的窗口推到 checkRateLimit 次（探针不进入模块 handler），
// 然后只向真实路由发 1 次请求——限流中间件在 h.Check 之前就把它挡掉。
// 断言拿到的是 429 而不是 h.Check 对非法 id 的 400，本身就证明请求没走到体检逻辑，
// 也就是说 7 类 DNS 查询一次都没发生。
func TestCheckRouteRejectsOverLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	c := memCache(t)
	saturate(t, c, scopeCheckRate, checkRateLimit)

	e, chains := newTestEngine(t, c)
	w := hit(e, checkCase.method, checkCase.path)
	if !isTooMany(t, w) {
		t.Fatalf("体检路由超过阈值 %d 次后仍放行（状态 %d，响应 %s，处理链 %v）——这条放大面没有限流",
			checkRateLimit, w.Code, w.Body.String(), chains[checkCase.template])
	}
}

// TestReadRoutesAreNotRateLimited 列表/详情不限流：即便写额度已被打满，GET 也必须放行（没有 429）。
func TestReadRoutesAreNotRateLimited(t *testing.T) {
	gin.SetMode(gin.TestMode)
	e, _ := newTestEngine(t, memCache(t))

	// 先把写额度打到超限，确认限流确实已生效（前置条件）。
	for i := 0; i < writeRateLimit+1; i++ {
		hit(e, http.MethodPost, "/api/v1/maildomains")
	}
	if w := hit(e, http.MethodPost, "/api/v1/maildomains"); !isTooMany(t, w) {
		t.Fatal("前置条件不成立：maildomain-write 没被打满")
	}
	for _, tc := range readCases {
		if w := hit(e, tc.method, tc.path); isTooMany(t, w) {
			t.Errorf("读路由被限流了（不该）: %s", tc.template)
		}
	}
	// 批量删与单条删共用 write scope：新增已打满，这里第一次就必须被挡（证明同 scope 共享额度）。
	if w := hit(e, http.MethodDelete, "/api/v1/maildomains"); !isTooMany(t, w) {
		t.Fatal("write scope 内不同路由应共享额度，批量删第一次就该被限流")
	}
}

// TestRateLimitScopeIsolation 证明两个 scope 各自独立计数，互不占额度：
// A) 打满 dns-check 后，体检 429 但普通新增照样放行；
// B) 打满 write 后，新增 429 但体检第一次不被限流——它只会被非法 id 的 handler 挡在 400，
//
//	400 而不是 DNS 结果，正是「没有真的向外解析」的证据。
//
// 若体检被挂到了 write scope（或两个限流复用了同一个 scope 名），A 会红；反向挂错则 B 会红。
func TestRateLimitScopeIsolation(t *testing.T) {
	gin.SetMode(gin.TestMode)

	t.Run("dnsCheckFullDoesNotBlockWrite", func(t *testing.T) {
		c := memCache(t)
		saturate(t, c, scopeCheckRate, checkRateLimit)
		e, _ := newTestEngine(t, c)
		if w := hit(e, checkCase.method, checkCase.path); !isTooMany(t, w) {
			t.Fatal("dns-check scope 打满后体检仍放行")
		}
		if w := hit(e, http.MethodPost, "/api/v1/maildomains"); isTooMany(t, w) {
			t.Fatal("普通增改删被 dns-check scope 连带限流，说明两类路由共用了 scope")
		}
	})

	t.Run("writeFullDoesNotBlockDnsCheck", func(t *testing.T) {
		e, _ := newTestEngine(t, memCache(t))
		for i := 0; i < writeRateLimit; i++ {
			if w := hit(e, http.MethodPost, "/api/v1/maildomains"); isTooMany(t, w) {
				t.Fatalf("预置 write 额度阶段就被限流: 第 %d 次", i+1)
			}
		}
		if w := hit(e, http.MethodPost, "/api/v1/maildomains"); !isTooMany(t, w) {
			t.Fatal("write scope 打满后新增仍放行")
		}
		// 体检只发这一条，而且 id 非法：handler 在 paramID 处 400 返回，不会走到 dnscheck。
		w := hit(e, checkCase.method, checkCase.path)
		if isTooMany(t, w) {
			t.Fatal("体检被 write scope 连带限流，说明两个 scope 共用了计数")
		}
		if w.Code != http.StatusBadRequest {
			t.Fatalf("体检应是 400（非法 id 在 paramID 处返回，绝不查 DNS），实际 %d (%s)", w.Code, w.Body.String())
		}
	})
}

// TestRateLimitGateHasTeeth 是负例，证明上面这套断言真的有牙而不是恒真：
// 第一步把探针阈值设成 1、连发两次，第二次必须正好是 429（若 isTooMany 写法有问题，这里就抓不住）；
// 第二步用同一个 cache、同一个 scope 名把计数补满，再打模块真实注册的写路由与体检路由，
// 第一次请求就必须是 429 —— 把 module.go 里的 writeLim / checkLim 摘掉，对应那一段立刻变红。
func TestRateLimitGateHasTeeth(t *testing.T) {
	gin.SetMode(gin.TestMode)

	// 1) 探针自证：阈值 1 时第一次放行、第二次 429。
	probe := gin.New()
	probe.Use(asSuper())
	probe.GET("/probe", middleware.RateLimit(memCache(t), zap.NewNop(), scopeWriteRate,
		middleware.ByUser(), 1, writeRateWindow), func(ctx *gin.Context) { ctx.Status(http.StatusOK) })
	if w := hit(probe, http.MethodGet, "/probe"); w.Code != http.StatusOK {
		t.Fatalf("阈值 1 的第一次请求应放行，实际 %d（探针本身写错了，下面的断言不可信）", w.Code)
	}
	if w := hit(probe, http.MethodGet, "/probe"); !isTooMany(t, w) {
		t.Fatalf("阈值 1 的第二次请求必须被限流，实际 %d（这套 429 断言恒真，抓不到漏挂限流）", w.Code)
	}

	// 2) write scope：计数已由探针落在 scopeWriteRate + 该用户 key 上，补满后
	//    真实新增路由的第一次请求必须被它自己的限流挡住（摘掉 writeLim 就是 400，这里会红）。
	cw := memCache(t)
	saturate(t, cw, scopeWriteRate, writeRateLimit)
	ew, chainsW := newTestEngine(t, cw)
	if w := hit(ew, http.MethodPost, "/api/v1/maildomains"); !isTooMany(t, w) {
		t.Fatalf("新增在 write 阈值 %d 打满后仍返回 %d，说明这条路由没挂 scope %q 的限流中间件（处理链 %v）",
			writeRateLimit, w.Code, scopeWriteRate, chainsW["POST /api/v1/maildomains"])
	}

	// 3) dns-check scope：同理，摘掉 checkLim 这里立刻变红（而请求会退化成非法 id 的 400）。
	//    注意这一段同样只发 1 次真实请求且在 handler 前被拦，外部解析器依然没被查过。
	cc := memCache(t)
	saturate(t, cc, scopeCheckRate, checkRateLimit)
	ec, chainsC := newTestEngine(t, cc)
	if w := hit(ec, checkCase.method, checkCase.path); !isTooMany(t, w) {
		t.Fatalf("体检在 dns-check 阈值 %d 打满后仍返回 %d，说明这条路由没挂 scope %q 的限流中间件（处理链 %v）",
			checkRateLimit, w.Code, scopeCheckRate, chainsC[checkCase.template])
	}
}
