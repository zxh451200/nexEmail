package jmap

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"testing"
)

func TestParseRequestCollectsEveryAccountID(t *testing.T) {
	body := []byte(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[
	  ["Email/query",{"accountId":"A1","filter":{"unreadEmails":true}},"c"],
	  ["Mailbox/set",{"accountId":"A2","update":{"m1":{"mailboxIds":{"x":true}}}},"d"],
	  ["Email/copy",{"fromAccountId":"A1","toAccountId":"A3"},"e"]
	]}`)
	r, err := ParseRequest(body)
	if err != nil {
		t.Fatalf("ParseRequest: %v", err)
	}
	if len(r.AccountIDs) != 3 {
		t.Fatalf("AccountIDs = %v, want 3 unique ids", r.AccountIDs)
	}
	for _, id := range []string{"A1", "A2", "A3"} {
		found := false
		for _, got := range r.AccountIDs {
			if got == id {
				found = true
			}
		}
		if !found {
			t.Errorf("AccountIDs missing %q: %v", id, r.AccountIDs)
		}
	}
	if len(r.Methods) != 3 {
		t.Errorf("Methods = %v", r.Methods)
	}
}

// 数据面代理绝不能成为管理面的后门：x: 方法与 Stalwart 私有命名空间都要拒。
func TestParseRequestRefusesManagementPlane(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"x method", `{"using":["urn:ietf:params:jmap:core","urn:stalwart:jmap"],"methodCalls":[["x:Account/set",{"accountId":"A1"},"c"]]}`},
		{"stalwart urn only", `{"using":["urn:stalwart:jmap"],"methodCalls":[["Email/get",{"accountId":"A1"},"c"]]}`},
		{"mixed case urn", `{"using":["URN:IETF:PARAMS:JMAP:CORE","UrN:StalWart:Jmap"],"methodCalls":[["Email/get",{"accountId":"A1"},"c"]]}`},
		// 只靠方法名前缀拦：删掉 HasPrefix("x:") 那道守卫时，这条必须变红。
		// 前面三条会同时被 using 检查兜住，单独留着它们证明不了前缀守卫有牙。
		{"x method without stalwart urn", `{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[["x:Domain/set",{"accountId":"A1"},"c"]]}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseRequest([]byte(tc.body))
			if !errors.Is(err, ErrAdminMethod) {
				t.Fatalf("err = %v, want ErrAdminMethod", err)
			}
		})
	}
}

func TestParseRequestRejectsAccountlessAndGarbage(t *testing.T) {
	if _, err := ParseRequest([]byte(`{"using":["urn:ietf:params:jmap:core"],"methodCalls":[]}`)); !errors.Is(err, ErrNoAccount) {
		t.Errorf("empty methodCalls err = %v, want ErrNoAccount", err)
	}
	if _, err := ParseRequest([]byte(`{"methodCalls":[["Email/get","not-an-object","c"]]}`)); !errors.Is(err, ErrBadRequest) {
		t.Errorf("bad args err = %v, want ErrBadRequest", err)
	}
	if _, err := ParseRequest([]byte(`not json`)); !errors.Is(err, ErrBadRequest) {
		t.Errorf("garbage err = %v, want ErrBadRequest", err)
	}
	// 有方法但没有 accountId：不允许拿它去蹭上游。
	if _, err := ParseRequest([]byte(`{"methodCalls":[["Core/echo",{},"c"]]}`)); !errors.Is(err, ErrNoAccount) {
		t.Errorf("accountless method err = %v, want ErrNoAccount", err)
	}
}

// 浏览器侧只应该看到指向代理的端点；任何能绕过代理的入口都必须被摘掉。
func TestRewriteForBrowserPinsEndpointsToStrips(t *testing.T) {
	doc := map[string]any{
		"apiUrl":            "https://mail.internal/jmap",
		"uploadUrl":         "https://mail/internal/upload/{accountId}",
		"downloadUrl":       "https://mail.internal/download/{accountId}/{blobId}/{type}/{name}",
		"eventSourceUrl":    "https://mail.internal/eventsource?accountId={accountId}",
		"webSocketUrl":      "wss://mail.internal/jmap-ws",
		"authenticationUrl": "https://mail.internal/api/auth",
		"refreshUrl":        "https://mail.internal/api/auth/token",
		"username":          "zhang@example.com",
		"capabilities":      map[string]any{"urn:ietf:params:jmap:core": map[string]any{"maxSizeUpload": 26214400}},
	}
	out := RewriteForBrowser(doc)

	if out["apiUrl"] != ProxyAPIPath {
		t.Errorf("apiUrl = %v", out["apiUrl"])
	}
	if out["uploadUrl"] != ProxyUploadPath {
		t.Errorf("uploadUrl = %v", out["uploadUrl"])
	}
	if !strings.HasPrefix(out["downloadUrl"].(string), "/api/v1/mail/blob/") {
		t.Errorf("downloadUrl = %v", out["downloadUrl"])
	}
	for _, k := range []string{"eventSourceUrl", "webSocketUrl", "authenticationUrl", "refreshUrl"} {
		if _, ok := out[k]; ok {
			t.Errorf("%s must be stripped from the browser-facing session", k)
		}
	}
	if out["username"] != "zhang@example.com" {
		t.Errorf("username lost: %v", out["username"])
	}
	// 不能就地改写调用方持有的文档（缓存里的那份要保住原端点）。
	if doc["apiUrl"] != "https://mail.internal/jmap" {
		t.Errorf("RewriteForBrowser mutated the source doc: %v", doc["apiUrl"])
	}
	if _, ok := doc["eventSourceUrl"]; !ok {
		t.Errorf("RewriteForBrowser mutated the source doc (eventSourceUrl gone)")
	}
}

// 实测上游 session 除三个主端点外还带绝对地址（capabilities 里的 blobUrl、publicUrls），
// 主机名是 Stalwart 自己配的（https://mail.local.test/…）。这些一律不许原样下发给浏览器。
func TestRewriteForBrowserLeavesNoUpstreamHost(t *testing.T) {
	doc := map[string]any{
		"apiUrl": "https://mail.local.test/jmap/",
		"capabilities": map[string]any{
			"urn:ietf:params:jmap:core": map[string]any{
				"blobUrl":     "https://mail.local.test/jmap/blob/{accountId}/{blobId}/{type}?name={name}",
				"downloadUrl": "https://mail.local.test/jmap/download/a/b?access_token=never",
			},
			"urn:stalwart:jmap": map[string]any{"management": true},
		},
		"publicUrls": []any{"https://mail.local.test/public/a", "already-relative"},
		// 实测：账号级 accountCapabilities 也带 urn:stalwart:jmap，光洗顶层 capabilities 漏一半
		"accounts": map[string]any{
			"c": map[string]any{
				"id": "c", "name": "u@x.test",
				"accountCapabilities": map[string]any{
					"urn:ietf:params:jmap:mail":  map[string]any{},
					"urn:stalwart:jmap":          map[string]any{"management": true},
					"urn:ietf:params:jmap:quota": map[string]any{"maxStorage": 1},
				},
			},
		},
		"username": "u@x.test",
	}
	out := RewriteForBrowser(doc)

	raw, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "mail.local.test") {
		t.Fatalf("上游主机名仍下发给浏览器: %s", raw)
	}
	if strings.Contains(string(raw), "urn:stalwart") {
		t.Fatalf("私有能力名不该下发: %s", raw)
	}
	caps, ok := out["capabilities"].(map[string]any)
	if !ok {
		t.Fatalf("capabilities 形状变了: %T", out["capabilities"])
	}
	core, ok := caps["urn:ietf:params:jmap:core"].(map[string]any)
	if !ok {
		t.Fatal("标准能力被误删")
	}
	if blob, _ := core["blobUrl"].(string); !strings.HasPrefix(blob, "/jmap/blob/") {
		t.Errorf("blobUrl 该收成同源路径，实际 %q", blob)
	}
	if _, ok := caps["urn:stalwart:jmap"]; ok {
		t.Error("urn:stalwart: 能力没被摘掉")
	}
	// 账号级也要摘（实测就是这一层带着它），但标准能力一条都不许误删
	acct, ok := out["accounts"].(map[string]any)["c"].(map[string]any)
	if !ok {
		t.Fatalf("accounts 结构被洗坏了: %T", out["accounts"])
	}
	ac, _ := acct["accountCapabilities"].(map[string]any)
	if _, bad := ac["urn:stalwart:jmap"]; bad {
		t.Error("账号级 urn:stalwart:jmap 没被摘掉")
	}
	if _, good := ac["urn:ietf:params:jmap:mail"]; !good {
		t.Error("账号级标准能力被误删")
	}
	// 绝不能就地改写缓存里的那份上游文档
	src, _ := json.Marshal(doc)
	if !strings.Contains(string(src), "mail.local.test") {
		t.Error("改写动了源文档（session 缓存会被污染）")
	}
}

// 一期不下发 push 端点，也不接受会驱动上游去访问任意 URL 的订阅请求。
func TestParseRequestRefusesPushSubscription(t *testing.T) {
	body := []byte(`{"using":["urn:ietf:params:jmap:core"],"methodCalls":[["PushSubscription/set",{"accountId":"A1"},"c"]]}`)
	if _, err := ParseRequest(body); !errors.Is(err, ErrPushDisabled) {
		t.Fatalf("err = %v, 期望 ErrPushDisabled", err)
	}
	// 方法名大小写换着写也不放过（JMAP 区分大小写，但我们不因此放宽）
	for _, name := range []string{"PushSubscription/set", "pushsubscription/SET", "PUSHSubScription/set"} {
		b := []byte(`{"using":["urn:ietf:params:jmap:core"],"methodCalls":[["` + name + `",{"accountId":"A1"},"c"]]}`)
		if _, err := ParseRequest(b); !errors.Is(err, ErrPushDisabled) {
			t.Errorf("%s 应被拒绝，得到 %v", name, err)
		}
	}
	// 相邻的真实能力不能被误伤
	okBody := []byte(`{"using":["urn:ietf:params:jmap:mail"],"methodCalls":[["Email/get",{"accountId":"A1"},"c"]]}`)
	if _, err := ParseRequest(okBody); err != nil {
		t.Errorf("Email/get 被误拒: %v", err)
	}
}

// base 里若手滑写了 userinfo，那串凭据会跟进每个出站地址与错误信息。
func TestTrimAdminBaseDropsUserinfo(t *testing.T) {
	cases := map[string]string{
		"https://admin:s3cret@mail.corp/":     "https://mail.corp",
		"https://mail.corp":                   "https://mail.corp",
		"https://user:pw@mail.corp:8443/jmap": "https://mail.corp:8443/jmap",
		"":                                    "",
		"not a url with spaces":               "not a url with spaces",
	}
	for in, want := range cases {
		if got := trimAdminBase(in); got != want {
			t.Errorf("trimAdminBase(%q) = %q, 期望 %q", in, got, want)
		}
	}
	if strings.Contains(trimAdminBase("https://admin:s3cret@mail.corp"), "s3cret") {
		t.Error("凭据没被剥掉")
	}
}

// 模板展开必须让「值经过编码后仍能被服务端原样解回」——type 里的斜杠尤其关键。
func TestExpandValuesRoundTrip(t *testing.T) {
	tpl := "/api/v1/mail/blob/{accountId}/{blobId}?type={type}&name={name}"
	vals := map[string]string{
		"accountId": "A1",
		"blobId":    "b/../../etc/passwd",
		"type":      "image/png",
		"name":      "a b.png",
	}
	got := Expand(tpl, vals)
	u, err := url.Parse(got)
	if err != nil {
		t.Fatalf("展开后不是合法 URL: %q err=%v", got, err)
	}
	if q := u.Query(); q.Get("type") != "image/png" || q.Get("name") != "a b.png" {
		t.Errorf("query 值没能原样解回: %q", u.RawQuery)
	}
	// blobId 里的斜杠必须被编码掉：路径段数不能因为值而变多，否则带斜杠的 id 能把请求打到别的路由上。
	// 用 EscapedPath 而不是 u.Path —— 后者是解码结果，斜杠本来就在，拿它断言等于没测。
	escaped := u.EscapedPath()
	if parts := strings.Split(strings.TrimPrefix(escaped, "/"), "/"); len(parts) != 6 {
		t.Errorf("路径段数 = %d（%q），期望 6 段", len(parts), escaped)
	}
	if !strings.Contains(escaped, "%2F") {
		t.Errorf("斜杠没被转义: %q", escaped)
	}
	if strings.Contains(got, "{") || strings.Contains(got, "}") {
		t.Errorf("占位符没被替换干净: %q", got)
	}
}

// 负例装置：只有 userID==7 能解析出凭据；未知 accountId 一律 ErrNotOwned。
type fakeResolver struct {
	creds map[string]string
	seen  []string
}

func defaultCreds() map[string]string {
	// 凭据形式是 `邮箱地址:口令`（实测数据面只认 Basic），代理侧只负责 base64。
	return map[string]string{
		"A1": "u1@x.test:secret-7",
		"A2": "u1@x.test:secret-7",
		"A3": "u3@x.test:other-7",
	}
}

func (f *fakeResolver) CredentialFor(_ context.Context, userID int64, accountID string) (string, error) {
	f.seen = append(f.seen, accountID)
	if userID != 7 {
		return "", ErrNotOwned
	}
	if c, ok := f.creds[accountID]; ok {
		return c, nil
	}
	return "", ErrNotOwned
}

func TestSessionTemplatePointAtProxy(t *testing.T) {
	var m map[string]any
	if err := json.Unmarshal([]byte(`{"apiUrl":"`+ProxyAPIPath+`"}`), &m); err != nil {
		t.Fatal(err)
	}
	if m["apiUrl"] != "/api/v1/mail/jmap" {
		t.Fatalf("ProxyAPIPath = %q", ProxyAPIPath)
	}
	// 上传/下载模板必须是我们路由真的能接住的形状（两段 + query），否则前端按模板拼出来的地址全是 404。
	for _, tpl := range []string{ProxyUploadPath, ProxyDownloadURL} {
		if !strings.HasPrefix(tpl, "/api/v1/mail/blob/") {
			t.Errorf("模板不在代理前缀下: %q", tpl)
		}
	}
	if strings.Count(ProxyDownloadURL, "/mail/blob/") != 1 {
		t.Errorf("download 模板段数不对: %q", ProxyDownloadURL)
	}
	if !strings.Contains(ProxyDownloadURL, "?type={type}&name={name}") {
		t.Errorf("download 模板必须把 type/name 放 query（斜杠不能进路径段）: %q", ProxyDownloadURL)
	}
}

func TestResolverKeepsOwner(t *testing.T) {
	r := &fakeResolver{creds: map[string]string{"A1": "secret"}}
	if _, err := r.CredentialFor(context.Background(), 8, "A1"); !errors.Is(err, ErrNotOwned) {
		t.Fatalf("other user's account must not resolve: %v", err)
	}
	if _, err := r.CredentialFor(context.Background(), 7, "UNKNOWN"); !errors.Is(err, ErrNotOwned) {
		t.Fatalf("unknown account must not resolve: %v", err)
	}
	if got, err := r.CredentialFor(context.Background(), 7, "A1"); err != nil || got != "secret" {
		t.Fatalf("owner resolve: %q %v", got, err)
	}
}
