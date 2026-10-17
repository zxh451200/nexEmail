package stalwart

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"nexemail/internal/mail/settings"
)

const testAdminKey = "SECRET-ADMIN-KEY-must-never-leak"

// newTestClient 起一个假 Stalwart：记录收到的请求体，返回预设响应。
func newTestClient(t *testing.T, handler http.HandlerFunc) (*Client, *string) {
	t.Helper()
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = string(b)
		if auth := r.Header.Get("Authorization"); auth != "Bearer "+testAdminKey {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"type":"about:blank","title":"unauthorized","detail":"bad key"}`))
			return
		}
		handler(w, r)
	}))
	t.Cleanup(srv.Close)

	cfg := settings.Defaults()
	cfg.URL = srv.URL
	cfg.SetAdminKey(testAdminKey)
	return New(cfg), &got
}

func okJSON(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}
}

func TestCallEnvelopeShape(t *testing.T) {
	c, got := newTestClient(t, okJSON(`{"methodResponses":[["x:Domain/set",{"created":{"1":{"id":"1"}}},"c"]]}`))
	calls := []any{[]any{"x:Domain/set", map[string]any{"create": map[string]any{}}, "c"}}
	body, status, err := c.Call(context.Background(), calls)
	if err != nil || status != 200 {
		t.Fatalf("Call 失败: status=%d err=%v", status, err)
	}
	var env struct {
		Using       []string            `json:"using"`
		MethodCalls [][]json.RawMessage `json:"methodCalls"`
	}
	if err := json.Unmarshal([]byte(*got), &env); err != nil {
		t.Fatal(err)
	}
	if len(env.Using) != 2 || env.Using[0] != urnCore || env.Using[1] != urnStalwart {
		t.Fatalf("using urn 不对: %+v", env.Using)
	}
	if len(env.MethodCalls) != 1 || string(env.MethodCalls[0][0]) != `"x:Domain/set"` {
		t.Fatalf("methodCalls 不对: %s", *got)
	}
	if len(body) == 0 {
		t.Fatal("响应体没返回")
	}
}

// TestEnsureDomainCreatesWhenMissing：查询未命中 → 走创建 → 回查拿 id。
func TestEnsureDomainCreatesWhenMissing(t *testing.T) {
	var calls int
	c, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 { // 首次 get：域不存在
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"domain":[]},"c"]]}`))
			return
		}
		if calls == 2 { // set 创建
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/set",{"created":{"new":{"id":"42"}}},"c"]]}`))
			return
		}
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"domain":[{"id":"42","name":"corp.example"}]},"c"]]}`))
	})
	id, err := c.EnsureDomain(context.Background(), "CORP.example")
	if err != nil {
		t.Fatalf("EnsureDomain: %v", err)
	}
	if id != "42" {
		t.Fatalf("期望 id=42，实际 %q", id)
	}
}

// TestEnsureDomainReusesExisting：已存在的域直接复用，不再创建。
func TestEnsureDomainReusesExisting(t *testing.T) {
	var created bool
	c, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if strings.Contains(string(b), "/set") {
			created = true
		}
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"domain":[{"id":"7","name":"corp.example"}]},"c"]]}`))
	})
	id, err := c.EnsureDomain(context.Background(), "corp.example")
	if err != nil {
		t.Fatal(err)
	}
	if id != "7" || created {
		t.Fatalf("已存在的域不该重复创建: id=%q created=%v", id, created)
	}
}

// TestCreateAppPasswordReturnsSecretOnce：明文只通过返回值出来一次，不进错误、不进日志字段。
func TestCreateAppPasswordReturnsSecretOnce(t *testing.T) {
	c, _ := newTestClient(t, okJSON(`{"methodResponses":[["x:AppPassword/set",{"created":{"new":{"id":"ap-1","password":"s3cr3t-once"}}},"c"]]}`))
	pw, id, err := c.CreateAppPassword(context.Background(), "prin-1", "默认口令", 0)
	if err != nil {
		t.Fatal(err)
	}
	if pw != "s3cr3t-once" || id != "ap-1" {
		t.Fatalf("口令/id 解析不对: %q %q", pw, id)
	}
}

// TestCreateAppPasswordRefusesMaskedSecret：上游只回掩码时必须明确失败，而不是把掩码当凭据存起来。
func TestCreateAppPasswordRefusesMaskedSecret(t *testing.T) {
	c, _ := newTestClient(t, okJSON(`{"methodResponses":[["x:AppPassword/set",{"created":{"new":{"id":"ap-1","password":"********"}}},"c"]]}`))
	if _, _, err := c.CreateAppPassword(context.Background(), "prin-1", "l", 0); err == nil {
		t.Fatal("掩码口令必须报错")
	}
}

// TestErrorBodyRedactsKey：上游 401 走 RFC 7807，错误串里绝不能出现 admin key。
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

// TestNotUpdatedSurfacesError：created/update 被上游拒绝时要报错。
func TestNotUpdatedSurfacesError(t *testing.T) {
	c, _ := newTestClient(t, okJSON(`{"methodResponses":[["x:Account/set",{"notUpdated":{"prin-1":{"type":"invalidProperties"}}},"c"]]}`))
	err := c.SetQuota(context.Background(), "prin-1", 100)
	if err == nil || !strings.Contains(err.Error(), "invalidProperties") {
		t.Fatalf("notUpdated 必须报错并带原因，实际 %v", err)
	}
	if strings.Contains(err.Error(), testAdminKey) {
		t.Fatal("错误串泄漏 admin key")
	}
}

func TestReadyRequiresBothEnvValues(t *testing.T) {
	cfg := settings.Defaults()
	if New(cfg).Ready() {
		t.Fatal("没 URL 没 key 不该 Ready")
	}
	cfg.URL = "https://mail.corp.example"
	if New(cfg).Ready() {
		t.Fatal("缺 admin key 不该 Ready")
	}
	cfg.SetAdminKey("ZZTESTKEYZZ")
	if !New(cfg).Ready() {
		t.Fatal("齐备时应当 Ready")
	}
	if strings.Contains(cfg.String(), "ZZTESTKEYZZ") || strings.Contains(cfg.GoString(), "ZZTESTKEYZZ") {
		t.Fatalf("String/GoString 泄漏了 key: %s", cfg.String())
	}
	b, _ := json.Marshal(cfg)
	if strings.Contains(string(b), "\"k\"") {
		t.Fatalf("JSON 序列化泄漏了 key: %s", b)
	}
}

// TestEnsureAccountCreatesAfterNotFoundQuery：查询「查无此账号」必须继续走创建，
// 而不是把 not found 当硬错误返回（这条链路最容易写错）。
func TestEnsureAccountCreatesAfterNotFoundQuery(t *testing.T) {
	var calls int
	c, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 {
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
			return
		}
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",{"created":{"new":{"id":"acct-5","principalId":"prin-5"}}},"c"]]}`))
	})
	acct, prin, err := c.EnsureAccount(context.Background(), "dom-1", "wang@corp.example", "小王")
	if err != nil {
		t.Fatalf("EnsureAccount: %v", err)
	}
	if acct != "acct-5" || prin != "prin-5" {
		t.Fatalf("id 解析不对: %q %q", acct, prin)
	}
}

// TestEnsureAccountFallsBackToPrincipalEqualAccount：响应里没有 principalId 时回退用账号 id。
func TestEnsureAccountFallsBackToPrincipalEqualAccount(t *testing.T) {
	var calls int
	c, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 {
			_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/get",{"account":[]},"c"]]}`))
			return
		}
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Account/set",{"created":{"new":{"id":"acct-6"}}},"c"]]}`))
	})
	acct, prin, err := c.EnsureAccount(context.Background(), "dom-1", "zhao@corp.example", "")
	if err != nil {
		t.Fatal(err)
	}
	if acct != "acct-6" || prin != "acct-6" {
		t.Fatalf("回退不对: acct=%q prin=%q", acct, prin)
	}
}
