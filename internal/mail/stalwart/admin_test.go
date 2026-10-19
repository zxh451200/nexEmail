package stalwart

// 这些断言钉的是**已在本地 Stalwart 0.16.26 社区版实测**出来的载荷形状（见 admin.go 末尾的实测记录）：
//   - 管理面入口是 POST {base}/jmap/，不是 {base}/api；
//   - 建账号是 {"@type":"User","name":本地部分,"domainId":域 id,"credentials":{"0":{...}}}，
//     `email` 根本不是可写属性 —— 谁把字段改回 email，TestEnsureAccountCreatePayloadShape 立刻变红；
//   - 一个账号只有一把 Password，所以「多出来的凭据条目」和「空 secret」都是非法形状；
//   - 应用专用口令与配额在这版上游做不到，必须显式拒绝且**一个请求都不发**。
// 另有一条安全不变式贯穿全文件：口令只允许出现在请求体的 secret 字段里，
// 绝不出现在错误串、返回值之外的参数或任何被记录下来的文本里。

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"nexemail/internal/mail/settings"
)

const (
	testAdminKey  = "SECRET-ADMIN-KEY-must-never-leak"
	testAdminUser = "admin@corp.example"
	testAdminPass = "SECRET-ADMIN-PASS-must-never-leak"

	// testDomainID / testAccountID 是上游回读出来的对象 id。
	// 实测普通账号的管理对象 id 就是它的 JMAP accountId，所以不再有独立的 principalId。
	testDomainID  = "dom-9"
	testAccountID = "acct-5"

	// testSecret 是提交给上游的初始口令。它只应出现在 credentials.0.secret 里。
	testSecret = "Init-Password-0x9c1-never-in-errors"
)

// call 是假上游收到的一次请求。
type call struct {
	path string
	auth string
	body string
}

type recorder struct {
	mu    sync.Mutex
	calls []call
}

func (r *recorder) add(c call) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, c)
}

func (r *recorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.calls)
}

func (r *recorder) at(i int) call {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i < 0 || i >= len(r.calls) {
		return call{}
	}
	return r.calls[i]
}

func (r *recorder) last(t *testing.T) call {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.calls) == 0 {
		t.Fatal("假上游一个请求都没收到，说明这段代码根本没走网络")
	}
	return r.calls[len(r.calls)-1]
}

// upstream 是假上游的应答逻辑：n 是本次请求的序号（从 1 开始）。
type upstream func(w http.ResponseWriter, c call, n int)

func okJSON(body string) upstream {
	return func(w http.ResponseWriter, _ call, _ int) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}
}

// serve 起一个校验鉴权头的假 Stalwart。鉴权头不符就返回 401，
// 这样「客户端把 Basic/Bearer 拼错」会体现为调用失败，而不是悄悄放过。
func serve(t *testing.T, wantAuth string, cfg *settings.Config, h upstream) (*Client, *recorder) {
	t.Helper()
	rec := &recorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		c := call{path: r.URL.Path, auth: r.Header.Get("Authorization"), body: string(b)}
		rec.add(c)
		if c.auth != wantAuth {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"type":"about:blank","title":"unauthorized","detail":"bad credentials"}`))
			return
		}
		h(w, c, rec.count())
	}))
	t.Cleanup(srv.Close)
	cfg.URL = srv.URL
	return New(cfg), rec
}

// newTestClient：配了 API key → 管理面走 Bearer（可选路径）。
func newTestClient(t *testing.T, h upstream) (*Client, *recorder) {
	t.Helper()
	cfg := settings.Defaults()
	cfg.SetAdminKey(testAdminKey)
	return serve(t, "Bearer "+testAdminKey, cfg, h)
}

// newBasicTestClient：社区版实测拿不到 API key，只能管理员邮箱+口令走 Basic（默认路径）。
func newBasicTestClient(t *testing.T, h upstream) (*Client, *recorder) {
	t.Helper()
	cfg := settings.Defaults()
	cfg.SetAdminBasic(testAdminUser, testAdminPass)
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte(testAdminUser+":"+testAdminPass))
	return serve(t, want, cfg, h)
}

// firstMethodCall 解析出 JMAP 信封里的第一个方法名与 args。
func firstMethodCall(t *testing.T, body string) (string, map[string]any) {
	t.Helper()
	var env struct {
		Using       []string `json:"using"`
		MethodCalls [][]any  `json:"methodCalls"`
	}
	if err := json.Unmarshal([]byte(body), &env); err != nil {
		t.Fatalf("请求体不是合法 JMAP 信封: %v\n%s", err, body)
	}
	if len(env.MethodCalls) == 0 || len(env.MethodCalls[0]) < 2 {
		t.Fatalf("请求体里没有 methodCalls: %s", body)
	}
	name, _ := env.MethodCalls[0][0].(string)
	args, _ := env.MethodCalls[0][1].(map[string]any)
	if args == nil {
		t.Fatalf("methodCalls[0][1] 不是对象: %s", body)
	}
	return name, args
}

func dig(t *testing.T, m map[string]any, key string) map[string]any {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("响应/请求里缺字段 %q: %+v", key, m)
	}
	sub, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("字段 %q 不是对象（%T）: %+v", key, v, m)
	}
	return sub
}

// createObject 取出 {"create":{"new":{…}}} 里那个待创建对象。
func createObject(t *testing.T, args map[string]any) map[string]any {
	t.Helper()
	return dig(t, dig(t, args, "create"), "new")
}

// TestCallEnvelopeShape：入口必须是 /jmap/（实测 {base}/api 是 404），信封 urn 与调用数组形状不变。
func TestCallEnvelopeShape(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Domain/set",{"created":{"1":{"id":"1"}}},"c"]]}`))
	calls := []any{[]any{"x:Domain/set", map[string]any{"create": map[string]any{}}, "c"}}
	body, status, err := c.Call(context.Background(), calls)
	if err != nil || status != 200 {
		t.Fatalf("Call 失败: status=%d err=%v", status, err)
	}
	got := rec.last(t)
	if APIPath != "/jmap/" {
		t.Fatalf("实测管理面入口是 /jmap/（{base}/api 返回 404），常量却写成了 %q", APIPath)
	}
	if got.path != APIPath {
		t.Fatalf("请求打到了 %q，期望 %q", got.path, APIPath)
	}
	var env struct {
		Using       []string            `json:"using"`
		MethodCalls [][]json.RawMessage `json:"methodCalls"`
	}
	if err := json.Unmarshal([]byte(got.body), &env); err != nil {
		t.Fatal(err)
	}
	if len(env.Using) != 2 || env.Using[0] != urnCore || env.Using[1] != urnStalwart {
		t.Fatalf("using urn 不对: %+v", env.Using)
	}
	if len(env.MethodCalls) != 1 || string(env.MethodCalls[0][0]) != `"x:Domain/set"` {
		t.Fatalf("methodCalls 不对: %s", got.body)
	}
	if len(body) == 0 {
		t.Fatal("响应体没返回")
	}
}

// TestAdminAuthPrefersBearerThenBasic：两种凭据的装配选择必须与 settings 的优先级一致，
// 且拼错的头会被假上游 401 打回（而不是当成成功）。
func TestAdminAuthPrefersBearerThenBasic(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Domain/get",{"domain":[]},"c"]]}`))
	if _, err := c.get(context.Background(), objDomain, map[string]any{"ids": nil}); err != nil {
		t.Fatalf("Bearer 路径应当可用: %v", err)
	}
	if auth := rec.last(t).auth; auth != "Bearer "+testAdminKey {
		t.Fatalf("配了 API key 就该用 Bearer，实际 %q", auth)
	}

	bc, brec := newBasicTestClient(t, okJSON(`{"methodResponses":[["x:Domain/get",{"domain":[]},"c"]]}`))
	if _, err := bc.get(context.Background(), objDomain, map[string]any{"ids": nil}); err != nil {
		t.Fatalf("Basic 路径应当可用（社区版实测唯一可用的管理面鉴权）: %v", err)
	}
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte(testAdminUser+":"+testAdminPass))
	if got := brec.last(t).auth; got != want {
		t.Fatalf("Basic 头拼错了: %q", got)
	}
	// 两种都配时，key 优先（保持「能拿到 API key 就用它」的文档承诺）。
	both := settings.Defaults()
	both.SetAdminKey(testAdminKey)
	both.SetAdminBasic(testAdminUser, testAdminPass)
	if New(both).authHeader() != "Bearer "+testAdminKey {
		t.Fatal("同时配置时应优先 Bearer")
	}
}

// TestEnsureDomainCreatesWhenMissing：查询未命中 → 走创建 → 用 created 里的 id。
func TestEnsureDomainCreatesWhenMissing(t *testing.T) {
	c, rec := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		switch n {
		case 1: // 首次 get：域不存在
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"domain":[]},"c"]]}`))
		case 2: // set 创建
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/set",{"created":{"new":{"id":"42"}}},"c"]]}`))
		default:
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"domain":[{"id":"42","name":"corp.example"}]},"c"]]}`))
		}
	})
	id, err := c.EnsureDomain(context.Background(), "CORP.example")
	if err != nil {
		t.Fatalf("EnsureDomain: %v", err)
	}
	if id != "42" {
		t.Fatalf("期望 id=42，实际 %q", id)
	}
	// 创建域的载荷：域名小写化后放 name，绝不带凭据类字段。
	name, args := firstMethodCall(t, rec.at(1).body)
	if !strings.HasSuffix(name, "Domain/set") {
		t.Fatalf("第二次调用应当是 Domain/set，实际 %q", name)
	}
	obj := createObject(t, args)
	if obj["name"] != "corp.example" {
		t.Fatalf("域名应当规范化成小写并放 name，实际 %+v", obj)
	}
	if _, ok := obj["credentials"]; ok {
		t.Fatal("创建域不该带 credentials")
	}
}

// TestEnsureDomainReusesExisting：已存在的域直接复用，不再创建。
func TestEnsureDomainReusesExisting(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Domain/get",{"domain":[{"id":"7","name":"corp.example"}]},"c"]]}`))
	id, err := c.EnsureDomain(context.Background(), "corp.example")
	if err != nil {
		t.Fatal(err)
	}
	if id != "7" {
		t.Fatalf("id=%q", id)
	}
	if rec.count() != 1 {
		t.Fatalf("已存在的域不该重复发创建请求，实际请求 %d 次", rec.count())
	}
	if strings.Contains(rec.last(t).body, "/set") {
		t.Fatal("已存在的域不该重复创建")
	}
}

// TestUnsupportedUpstreamCapabilitiesRefuseWithoutRequest：
// 实测这版上游建不出 x:AppPassword（四种字段组合全 notFound）、也没有可写配额属性，
// 所以这三个入口必须**立刻返回显式错误**并且一个请求都不发 —— 发一次注定失败的请求
// 既浪费时间又可能在日志里留下口令。
func TestUnsupportedUpstreamCapabilitiesRefuseWithoutRequest(t *testing.T) {
	var hit bool
	c, rec := newTestClient(t, func(w http.ResponseWriter, _ call, _ int) {
		hit = true
		okJSON(`{"methodResponses":[["x:Account/set",{},"c"]]}`)(w, call{}, 1)
	})
	ctx := context.Background()

	pw, id, err := c.CreateAppPassword(ctx, testAccountID, "设备口令", 0)
	if !errors.Is(err, ErrSingleCredential) {
		t.Fatalf("签发应用口令必须返回 ErrSingleCredential，实际 %v", err)
	}
	if pw != "" || id != "" {
		t.Fatalf("拒绝时不能返回任何凭据内容: pw=%q id=%q", pw, id)
	}
	if err := c.RevokeAppPassword(ctx, "ap-1"); !errors.Is(err, ErrSingleCredential) {
		t.Fatalf("吊销应用口令必须返回 ErrSingleCredential，实际 %v", err)
	}
	if err := c.SetQuota(ctx, testAccountID, 100); !errors.Is(err, ErrNoQuotaField) {
		t.Fatalf("设置配额必须返回 ErrNoQuotaField，实际 %v", err)
	}
	if hit || rec.count() != 0 {
		t.Fatalf("做不到的能力不该向下游发请求，实际发了 %d 次", rec.count())
	}
	// 拒绝原因必须是可读文本（业务层要把它原样讲给用户）。
	if !strings.Contains(ErrSingleCredential.Error(), "口令") || !strings.Contains(ErrNoQuotaField.Error(), "配额") {
		t.Fatal("显式拒绝的错误文本必须能给人看")
	}
}

// TestErrorBodyRedactsKey：连不上时错误串里绝不能出现 admin key。
func TestErrorBodyRedactsKey(t *testing.T) {
	cfg := settings.Defaults()
	cfg.URL = "http://127.0.0.1:1" // 连不上也没关系，这里测的是错误构造
	cfg.SetAdminKey(testAdminKey)
	c := New(cfg)
	_, _, err := c.Call(context.Background(), []any{[]any{"x:Domain/set", map[string]any{}, "c"}})
	if err == nil {
		t.Fatal("连不上必须返回错误")
	}
	if strings.Contains(err.Error(), testAdminKey) {
		t.Fatalf("错误串泄漏 admin key: %v", err)
	}

	bcfg := settings.Defaults()
	bcfg.URL = "http://127.0.0.1:1"
	bcfg.SetAdminBasic(testAdminUser, testAdminPass)
	_, _, err = New(bcfg).Call(context.Background(), []any{[]any{"x:Domain/set", map[string]any{}, "c"}})
	if err == nil {
		t.Fatal("连不上必须返回错误")
	}
	if strings.Contains(err.Error(), testAdminPass) {
		t.Fatalf("错误串泄漏管理面口令: %v", err)
	}
	// 传输层错误也只记 URL，不含 Authorization。
	if strings.Contains(err.Error(), "Basic ") || strings.Contains(err.Error(), "Bearer ") {
		t.Fatalf("错误串泄漏鉴权头: %v", err)
	}
}

func TestProblemParsingIsLenient(t *testing.T) {
	e := parseProblem(http.StatusConflict, []byte("not json at all"))
	if e == nil || e.Status != http.StatusConflict || e.Title == "" {
		t.Fatalf("非 RFC7807 体也要构造出可用错误: %+v", e)
	}
	if strings.Contains(e.Error(), "not json") {
		t.Fatal("错误串不该回吐原始响应体（可能含口令）")
	}
	e2 := parseProblem(http.StatusNotFound, []byte(`{"title":"not-found","detail":"域不存在"}`))
	if !e2.IsNotFound() || !strings.Contains(e2.Error(), "域不存在") {
		t.Fatalf("RFC7807 解析不对: %+v / %v", e2, e2.Error())
	}
}

// TestFirstResponseToleratesGarbage：结构怪异或 *:error 都返回错误而不是 panic。
func TestFirstResponseToleratesGarbage(t *testing.T) {
	for _, raw := range []string{`{}`, `{"methodResponses":[]}`, `{"methodResponses":[["x"]]}`, `nope`} {
		if _, err := firstResponse([]byte(raw), "x:Account/set"); err == nil {
			t.Fatalf("畸形响应必须报错: %s", raw)
		}
	}
	if _, err := firstResponse([]byte(`{"methodResponses":[["x:Account/set:error",{"type":"serverError","detail":"炸了"},"c"]]}`), "x:Account/set"); err == nil ||
		!strings.Contains(err.Error(), "serverError") {
		t.Fatal("JMAP method error 没被翻译成错误")
	}
}

// TestNotUpdatedSurfacesError：update 被上游拒绝时要报错并带原因，且不含任何凭据。
func TestNotUpdatedSurfacesError(t *testing.T) {
	c, _ := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/set",{"notUpdated":{"prin-1":{"type":"invalidProperties"}}},"c"]]}`))
	err := c.SetCredential(context.Background(), testDomainID, "prin-1", testSecret)
	if err == nil || !strings.Contains(err.Error(), "invalidProperties") {
		t.Fatalf("notUpdated 必须报错并带原因，实际 %v", err)
	}
	if strings.Contains(err.Error(), testAdminKey) || strings.Contains(err.Error(), testSecret) {
		t.Fatalf("错误串泄漏了凭据: %v", err)
	}
}

func TestReadyRequiresBothEnvValues(t *testing.T) {
	cfg := settings.Defaults()
	if New(cfg).Ready() {
		t.Fatal("没 URL 没凭据不该 Ready")
	}
	cfg.URL = "https://mail.corp.example"
	if New(cfg).Ready() {
		t.Fatal("缺管理面凭据不该 Ready")
	}
	// 只有 Basic 的一半也不算配齐（口令或用户名缺一个都会 401）。
	cfg.SetAdminBasic(testAdminUser, "")
	if New(cfg).Ready() {
		t.Fatal("只有 Basic 用户名不该 Ready")
	}
	cfg.SetAdminBasic(testAdminUser, testAdminPass)
	if !New(cfg).Ready() {
		t.Fatal("Basic 齐备时应当 Ready（社区版实测路径）")
	}
	cfg.SetAdminKey("ZZTESTKEYZZ")
	if !New(cfg).Ready() {
		t.Fatal("API key 齐备时也应当 Ready")
	}
	for _, s := range []string{cfg.String(), cfg.GoString()} {
		if strings.Contains(s, "ZZTESTKEYZZ") || strings.Contains(s, testAdminPass) || strings.Contains(s, testAdminKey) {
			t.Fatalf("String/GoString 泄漏了凭据: %s", s)
		}
	}
	b, _ := json.Marshal(cfg)
	if strings.Contains(string(b), "\"k\"") || strings.Contains(string(b), testAdminPass) || strings.Contains(string(b), testAdminKey) {
		t.Fatalf("JSON 序列化泄漏了凭据: %s", b)
	}
}

// TestEnsureAccountCreatesAfterNotFoundQuery：查询「查无此账号」必须继续走创建，
// 而不是把 not found 当硬错误返回（这条链路最容易写错）。
// 实测普通账号的 id 就是它的 accountId，所以返回值只有一个 id。
func TestEnsureAccountCreatesAfterNotFoundQuery(t *testing.T) {
	c, rec := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		if n == 1 {
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
			return
		}
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",{"created":{"new":{"id":"` + testAccountID + `"}}},"c"]]}`))
	})
	id, err := c.EnsureAccount(context.Background(), testDomainID, "wang@corp.example", testSecret)
	if err != nil {
		t.Fatalf("EnsureAccount: %v", err)
	}
	if id != testAccountID {
		t.Fatalf("期望 id=%s，实际 %q", testAccountID, id)
	}
	if rec.count() != 2 {
		t.Fatalf("查询未命中后应当恰好再发一次创建，实际请求 %d 次", rec.count())
	}
}

// TestEnsureAccountCreatePayloadShape 把实测出来的 create 载荷钉死：
//
//	{"@type":"User","name":"<本地部分>","domainId":"<域 id>","credentials":{"0":{"@type":"Password","secret":"…"}}}
//
// `email` 不是属性（服务端派生 emailAddress 且不可写），所以这里必须**绝不含 email 字段**；
// `name` 只能是本地部分，给完整地址上游报 "Invalid email local part"。
func TestEnsureAccountCreatePayloadShape(t *testing.T) {
	c, rec := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		if n == 1 {
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
			return
		}
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",{"created":{"new":{"id":"acct-7"}}},"c"]]}`))
	})
	if _, err := c.EnsureAccount(context.Background(), testDomainID, "Wang@corp.example", testSecret); err != nil {
		t.Fatalf("EnsureAccount: %v", err)
	}
	name, args := firstMethodCall(t, rec.last(t).body)
	if !strings.HasSuffix(name, "Account/set") {
		t.Fatalf("创建账号应当调 Account/set，实际 %q", name)
	}
	body := rec.last(t).body
	for _, forbidden := range []string{`"email"`, `"emailAddress"`, `"principalId"`, `"quota"`} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("create 载荷里不允许出现 %s（实测不是可写属性）: %s", forbidden, body)
		}
	}
	if _, ok := args["update"]; ok {
		t.Fatal("创建阶段应当用 create，不是 update")
	}
	if _, ok := args["create"]; !ok {
		t.Fatalf("创建载荷必须有 create 段: %+v", args)
	}
	obj := createObject(t, args)

	// 必填四项，一个都不能少。
	if obj["@type"] != "User" {
		t.Fatalf("@type 必须是 User，实际 %+v", obj["@type"])
	}
	if obj["name"] != "wang" {
		t.Fatalf("name 必须是**小写本地部分**（不是完整地址、不是显示名），实际 %q", obj["name"])
	}
	if obj["domainId"] != testDomainID {
		t.Fatalf("create 里 domainId 必填（实测缺失报 validationFailed），实际 %v", obj["domainId"])
	}
	creds := dig(t, obj, "credentials")
	if len(creds) != 1 {
		t.Fatalf("实测每账号只允许一把 Password，载荷里却发了 %d 条: %+v", len(creds), creds)
	}
	cred0 := dig(t, creds, "0")
	if cred0["@type"] != "Password" {
		t.Fatalf("凭据 @type 必须是 Password，实际 %v", cred0["@type"])
	}
	if cred0["secret"] != testSecret {
		t.Fatal("口令必须原样放进 credentials.0.secret")
	}
	// 明文只允许出现在这一处；邮箱地址本身是 name+domainId 拼出来的，不额外塞字段。
	if n := strings.Count(body, testSecret); n != 1 {
		t.Fatalf("明文口令应当在请求体里恰好出现 1 次，实际 %d 次", n)
	}
	// 载荷键集合必须恰好是这四个：多加字段（比如又去写 email）上游会报 Invalid property。
	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	if len(keys) != 4 {
		t.Fatalf("create 对象多出字段了（期望 @type/name/domainId/credentials）: %v", keys)
	}
}

// TestEnsureAccountValidatesArgsBeforeAnyRequest：参数不全时必须在下发前失败，
// 尤其是空口令 —— 否则会建出一个「没有凭据」的账号，看起来像开通成功。
func TestEnsureAccountValidatesArgsBeforeAnyRequest(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/set",{},"c"]]}`))
	ctx := context.Background()
	for _, tc := range []struct{ domainID, email, pass string }{
		{"", "a@corp.example", testSecret},       // 域 id 必填
		{testDomainID, "no-at-sign", testSecret}, // 非法地址
		{testDomainID, "", testSecret},           // 空地址
	} {
		if _, err := c.EnsureAccount(ctx, tc.domainID, tc.email, tc.pass); err == nil {
			t.Errorf("domainID=%q email=%q 应当被拒", tc.domainID, tc.email)
		}
	}
	if rec.count() != 0 {
		t.Fatalf("参数校验失败时一个请求都不该发，实际 %d 次", rec.count())
	}
	// 空口令：实现先查后判（查无此号才需要口令），所以允许发生只读查询，
	// 但绝不能把「不带凭据的 create」发出去 —— 那会建出一个登不进去却台账成功的账号。
	if _, err := c.EnsureAccount(ctx, testDomainID, "a@corp.example", "   "); err == nil {
		t.Fatal("空口令创建必须被拒（上游不接受「先建号再补口令」）")
	}
	for i := 0; i < rec.count(); i++ {
		if strings.Contains(rec.at(i).body, "Account/set") {
			t.Fatalf("空口令却发出了写请求: %s", rec.at(i).body)
		}
	}
}

// TestEnsureAccountExistingKeepsCredentialUntouched：已存在的邮箱只返回 id，
// 绝不重发 set（否则等于把用户口令换掉，是最危险的静默副作用）。
func TestEnsureAccountExistingKeepsCredentialUntouched(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/get",{"account":[`+
		`{"id":"acct-8","emailAddress":"li@corp.example","name":"li"}]},"c"]]}`))
	id, err := c.EnsureAccount(context.Background(), testDomainID, "li@corp.example", testSecret)
	if err != nil {
		t.Fatal(err)
	}
	if id != "acct-8" {
		t.Fatalf("id=%q", id)
	}
	if rec.count() != 1 || strings.Contains(rec.last(t).body, "/set") {
		t.Fatalf("已存在的账号不能改凭据，实际请求 %d 次: %s", rec.count(), rec.last(t).body)
	}
}

// TestEnsureAccountFallsBackToLookupWhenNoCreatedID：created 的键是临时 id（"new"）时
// 必须回查一次拿真实 id；回查不到就报错，绝不把 "new" 当对象 id 落库。
func TestEnsureAccountFallsBackToLookupWhenNoCreatedID(t *testing.T) {
	var calls int
	c, _ := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		calls = n
		switch n {
		case 1: // 查无此账号
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
		case 2: // created 只有临时键，没有 id
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",{"created":{"new":{}}},"c"]]}`))
		default: // 回查命中：实测 id == accountId
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[` +
				`{"id":"acct-6","emailAddress":"zhao@corp.example"}]},"c"]]}`))
		}
	})
	id, err := c.EnsureAccount(context.Background(), testDomainID, "zhao@corp.example", testSecret)
	if err != nil {
		t.Fatal(err)
	}
	if id != "acct-6" {
		t.Fatalf("回退到回查应当拿到真实 id，实际 %q", id)
	}
	if calls != 3 {
		t.Fatalf("期望 查询→创建→回查 三次调用，实际 %d", calls)
	}
}

// TestEnsureAccountLookupFailureDoesNotInventID：created 没 id 且回查也查不到时，
// 必须报错，绝不能把临时键（"new"）或空串当账号 id 交给台账。
func TestEnsureAccountLookupFailureDoesNotInventID(t *testing.T) {
	var calls int
	c, _ := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		calls = n
		switch n {
		case 1: // 查无此账号
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
		case 2: // created 里只有临时键，没有可用 id
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",{"created":{"new":{}}},"c"]]}`))
		default: // 回查还是没有
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
		}
	})
	if _, err := c.EnsureAccount(context.Background(), testDomainID, "qin@corp.example", testSecret); err == nil {
		t.Fatal("拿不到真实 id 必须报错")
	}
	if calls < 3 {
		t.Fatalf("创建后应当回查一次确认 id，实际调用 %d 次", calls)
	}
}

// TestSetCredentialPayload：口令整 map 替换、只发一条、domainId 必填（实测 update 也要带）。
func TestSetCredentialPayload(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/set",{"updated":{"acct-5":null}},"c"]]}`))
	if err := c.SetCredential(context.Background(), testDomainID, testAccountID, testSecret); err != nil {
		t.Fatal(err)
	}
	_, args := firstMethodCall(t, rec.last(t).body)
	up := dig(t, args, "update")
	props := dig(t, up, testAccountID)
	if props["domainId"] != testDomainID {
		t.Fatalf("update 里 domainId 必填，实际 %+v", props)
	}
	creds := dig(t, props, "credentials")
	if len(creds) != 1 {
		t.Fatalf("只允许一把凭据，实际发了 %d 条", len(creds))
	}
	if c0 := dig(t, creds, "0"); c0["@type"] != "Password" || c0["secret"] != testSecret {
		t.Fatalf("凭据形状不对: %+v", c0)
	}
	if err := c.SetCredential(context.Background(), testDomainID, testAccountID, ""); err == nil {
		t.Fatal("空口令不能当凭据写上去")
	}
	if err := c.SetCredential(context.Background(), "", testAccountID, testSecret); err == nil {
		t.Fatal("缺 domainId 的更新必须报错（上游会 validationFailed）")
	}
}

// TestDisableLoginClearsCredentials 是「停用不删号」的实现形状：
// 实测 credentials={} 之后 Basic 立刻 401，而账号、别名与邮件都还在。
func TestDisableLoginClearsCredentials(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/set",{"updated":{"acct-5":null}},"c"]]}`))
	if err := c.DisableLogin(context.Background(), testDomainID, testAccountID); err != nil {
		t.Fatal(err)
	}
	body := rec.last(t).body
	if strings.Contains(body, "secret") || strings.Contains(body, testSecret) {
		t.Fatalf("停用不该再带任何口令: %s", body)
	}
	_, args := firstMethodCall(t, body)
	props := dig(t, dig(t, args, "update"), testAccountID)
	creds := dig(t, props, "credentials")
	if len(creds) != 0 {
		t.Fatalf("停用必须是空 credentials（整 map 替换），实际 %+v", creds)
	}
	if props["domainId"] != testDomainID {
		t.Fatalf("停用也要带 domainId，实际 %+v", props)
	}
}

// TestSetAliasesPayloadShape 把别名载荷钉成实测形状：
//
//	{"aliases":{"0":{"name":"<本地部分>","domainId":"<域 id>"}, "1":{…}}}
//
// 只给 name 报 "Required, property domainId"，给完整地址报 "Invalid email local part"；
// 键必须是连续的 "0","1",…（不是数组）；上游是整表替换，所以空列表必须发成空 map。
func TestSetAliasesPayloadShape(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/set",{"updated":{"acct-5":null}},"c"]]}`))
	if err := c.SetAliases(context.Background(), testDomainID, testAccountID, []string{"Ops", " a.b+c ", ""}); err != nil {
		t.Fatal(err)
	}
	_, args := firstMethodCall(t, rec.last(t).body)
	props := dig(t, dig(t, args, "update"), testAccountID)
	if props["domainId"] != testDomainID {
		t.Fatalf("整账号更新也要带 domainId: %+v", props)
	}
	aliases := dig(t, props, "aliases")
	if len(aliases) != 2 {
		t.Fatalf("空本地部分该被丢掉，期望 2 条，实际 %+v", aliases)
	}
	for _, key := range []string{"0", "1"} {
		e := dig(t, aliases, key)
		if e["domainId"] != testDomainID {
			t.Fatalf("别名条目 %s 必须自带 domainId（实测缺失报 Required, property domainId）: %+v", key, e)
		}
		if _, ok := e["name"].(string); !ok {
			t.Fatalf("别名 name 必须是字符串: %+v", e)
		}
		if strings.Contains(e["name"].(string), "@") {
			t.Fatalf("别名必须是本地部分，给完整地址上游报 Invalid email local part: %v", e["name"])
		}
		for _, forbidden := range []string{"email", "emailAddress", "alias"} {
			if _, ok := e[forbidden]; ok {
				t.Fatalf("别名条目多了不可写字段 %q: %+v", forbidden, e)
			}
		}
	}
	if dig(t, aliases, "0")["name"] != "ops" || dig(t, aliases, "1")["name"] != "a.b+c" {
		t.Fatalf("别名要小写+去空白并保持顺序: %+v", aliases)
	}

	// 整表替换语义：清空必须发空 map，而不是省略字段（省略 = 不改，会留下孤儿别名）。
	if err := c.SetAliases(context.Background(), testDomainID, testAccountID, nil); err != nil {
		t.Fatal(err)
	}
	_, clearArgs := firstMethodCall(t, rec.last(t).body)
	props = dig(t, dig(t, clearArgs, "update"), testAccountID)
	if _, ok := props["aliases"]; !ok {
		t.Fatal("aliases 键必须存在（整表替换：省略等于不改，会留下孤儿别名）")
	}
	if len(dig(t, props, "aliases")) != 0 {
		t.Fatalf("清空要发成空 map，实际 %+v", props["aliases"])
	}
}

// TestAccountGetUsesNilIds：列全部对象的查询形状（实测 ids:null = 全量）。
func TestAccountGetUsesNilIds(t *testing.T) {
	c, rec := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
	if _, err := c.findAccount(context.Background(), "nobody@corp.example", "nobody", testDomainID); err == nil {
		t.Fatal("查不到就该报错")
	}
	_, args := firstMethodCall(t, rec.last(t).body)
	if v, ok := args["ids"]; !ok || v != nil {
		t.Fatalf("全量查询要发 ids:null，实际 %+v", args)
	}
}

// TestAccountMatchesDomain：一台实例可以有多域，两个域都可能有 ops 这个本地部分。
// 回退分支（没有 emailAddress 时比 name）**必须再核对 domainId**，
// 否则会把 A 域的账号当成 B 域的复用掉 —— 第二个邮箱永远建不出来，而且是静默的。
func TestAccountMatchesDomain(t *testing.T) {
	obj := map[string]any{"id": "12", "name": "ops", "domainId": "dom-a"}
	if !accountMatches(obj, "ops@a.example", "ops", "dom-a") {
		t.Fatal("同域同名应当命中")
	}
	if accountMatches(obj, "ops@b.example", "ops", "dom-b") {
		t.Fatal("跨域同名绝不能算命中")
	}
	// emailAddress 是服务端派生的权威值，优先于 name+domainId 的回退分支。
	withAddr := map[string]any{"id": "12", "name": "ops", "domainId": "dom-a", "emailAddress": "ops@a.example"}
	if !accountMatches(withAddr, "ops@a.example", "ops", "dom-b") {
		t.Fatal("emailAddress 相符就该命中（权威判断在前）")
	}
	if accountMatches(map[string]any{"id": "13", "emailAddress": "ops@a.example"}, "ops@b.example", "ops", "dom-b") {
		t.Fatal("emailAddress 不符时不能靠 name 兜住")
	}
	// 台账里没有 domainId 的历史对象：宁可不命中，也不要拿它当「已存在」。
	if accountMatches(map[string]any{"id": "14", "name": "ops"}, "ops@b.example", "ops", "dom-b") {
		t.Fatal("缺 domainId 的对象不能靠 name 兜住")
	}
}

// TestCreatedIDIgnoresErrorEntries：created 里回 *:error 时必须当作「没建成」，
// 否则会把一个错误对象 id 写进台账。
func TestCreatedIDIgnoresErrorEntries(t *testing.T) {
	c, _ := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		switch n {
		case 1:
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
		case 2:
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",` +
				`{"created":{"new":{"type":"invalidProperties","description":"域不存在"}}},"c"]]}`))
		default:
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
		}
	})
	_, err := c.EnsureAccount(context.Background(), testDomainID, "sun@corp.example", testSecret)
	if err == nil {
		t.Fatal("created 里是错误对象时必须失败，不能把失败当开通成功")
	}
	if strings.Contains(err.Error(), testSecret) {
		t.Fatalf("错误串泄漏口令: %v", err)
	}
}

// TestPatchRequiresUpdatedEvidence：方法 ok 但没有 updated[id] 必须算失败。
// 上游可能"回 ok 却整批静默忽略"（数据面实测到过同款形态），只看有没有报错就会把
// 一次根本没发生的改动记成成功——这里有负证据要求：updated 里必须有这个 id（值 null 也算）。
func TestPatchRequiresUpdatedEvidence(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"响应里根本没有 updated", `{"methodResponses":[["x:Account/set",{"accountId":"acct-5"},"c"]]}`},
		{"updated 里没有这个 id", `{"methodResponses":[["x:Account/set",{"updated":{"someone-else":null}},"c"]]}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, _ := newTestClient(t, okJSON(tc.body))
			err := c.SetCredential(context.Background(), testDomainID, testAccountID, testSecret)
			if err == nil {
				t.Fatal("缺少 updated 证据时不能返回成功")
			}
			if !strings.Contains(err.Error(), "missing-updated-entry") {
				t.Fatalf("错误里应带 missing-updated-entry，实际 %v", err)
			}
			if strings.Contains(err.Error(), testSecret) {
				t.Fatal("错误文本里出现了口令")
			}
		})
	}
}
