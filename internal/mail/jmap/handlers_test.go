package jmap

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"nexemail/core/auth"
	"nexemail/pkg/idgen"
)

// 假 Stalwart：只给 session 文档与三个端点，并统计自己被打了多少次。
// 测试的核心断言就是「不该出去的请求一次都没出去」。
type upstream struct {
	apiHost string // session 文档里自报的端点前缀；置成别的 host 就能验证同主机校验

	jmapHits   int
	uploadHits int
	dlHits     int
	sessHits   int
	authSeen   []string
}

func (u *upstream) mux() *http.ServeMux {
	mux := http.NewServeMux()
	// 请求时再取 apiHost：服务器地址要等 httptest 起来才知道。
	doc := func() map[string]any {
		host := u.apiHost
		return map[string]any{
			"apiUrl":         host + "/jmap",
			"uploadUrl":      host + "/upload/{accountId}",
			"downloadUrl":    host + "/download/{accountId}/{blobId}/{type}/{name}",
			"eventSourceUrl": host + "/eventsource?accountId={accountId}",
			"webSocketUrl":   host + "/ws",
			"capabilities":   map[string]any{},
			"username":       "zhang@example.com",
		}
	}
	mux.HandleFunc(SessionPath, func(w http.ResponseWriter, r *http.Request) {
		u.sessHits++
		u.authSeen = append(u.authSeen, r.Header.Get("Authorization"))
		_ = json.NewEncoder(w).Encode(doc())
	})
	mux.HandleFunc("/jmap", func(w http.ResponseWriter, r *http.Request) {
		u.jmapHits++
		if r.Header.Get("Authorization") != basicHeader("u1@x.test:secret-7") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"methodCalls":[["Email/get",{"accountId":"A1","list":[],"state":"s1"},"c"]]}`)
	})
	mux.HandleFunc("/upload/", func(w http.ResponseWriter, r *http.Request) {
		u.uploadHits++
		_, _ = io.Copy(io.Discard, r.Body)
		_, _ = io.WriteString(w, `{"blobId":"b1","size":3,"type":"text/plain","name":"a.txt"}`)
	})
	mux.HandleFunc("/download/", func(w http.ResponseWriter, r *http.Request) {
		u.dlHits++
		w.Header().Set("Content-Type", "image/png")
		_, _ = io.WriteString(w, "PNG")
	})
	return mux
}

func newHandler(t *testing.T, blocked func(string) bool) (*Handler, *upstream) {
	t.Helper()
	return newHandlerWithAPIHost(t, "", blocked)
}

// apiHostOverride 让 session 文档指向别的主机，用来验证同主机转发校验。
func newHandlerWithAPIHost(t *testing.T, apiHostOverride string, blocked func(string) bool) (*Handler, *upstream) {
	t.Helper()
	return newHandlerWith(t, apiHostOverride, blocked, &fakeResolver{creds: defaultCreds()})
}

func newHandlerWith(t *testing.T, apiHostOverride string, blocked func(string) bool, res Resolver) (*Handler, *upstream) {
	t.Helper()
	up := &upstream{}
	srv := httptest.NewServer(up.mux())
	t.Cleanup(srv.Close)
	if apiHostOverride == "" {
		up.apiHost = strings.TrimRight(srv.URL, "/")
	} else {
		up.apiHost = apiHostOverride
	}

	px := NewProxy(srv.URL, res, Options{
		Timeout: 5 * time.Second,
		MaxCall: 1 << 20,
		MaxBlob: 1 << 20,
		Blocked: blocked,
	})
	return NewHandler(px, zap.NewNop()), up
}

// scopedResolver 比 fakeResolver 更贴近真后端。真实实现是**按 user_id 与 account_id 一起查台账**
// （internal/modules/mailaccount/credential.go 的 CredentialFor），而 fakeResolver 只按
// `userID != 7` 一刀切，演不出「这个 accountId 确实存在、但属于另一个人」。
// Session 的 `?accountId=` 与 blob 的 `:accountId` 都直接吃客户端给的 id，
// 这个区别必须能表达——否则把归属校验删掉也不会有任何测试变红。
type scopedResolver struct{ owner map[string]int64 }

func (s scopedResolver) CredentialFor(_ context.Context, userID int64, accountID string) (string, error) {
	if want, ok := s.owner[accountID]; !ok || want != userID {
		return "", ErrNotOwned
	}
	c, ok := defaultCreds()[accountID]
	if !ok {
		return "", ErrNotOwned
	}
	return c, nil
}

// GET /mail/session 带上别人的 accountId 必须 403，且一次都不许去上游取 session：
// 那一步拿的是**别人邮箱的凭据**，回给浏览器的端点与账号视图也就跟着是别人的。
func TestSessionRejectsForeignAccountID(t *testing.T) {
	res := scopedResolver{owner: map[string]int64{"A1": 7, "A2": 7, "A3": 3}}

	h, up := newHandlerWith(t, "", nil, res)
	if w := get(t, routerFor(h, 7), "/mail/session?accountId=A3"); w.Code != http.StatusForbidden {
		t.Fatalf("foreign: status = %d, want 403 (body=%s)", w.Code, w.Body.String())
	}
	if up.sessHits != 0 {
		t.Fatalf("越权的 session 请求打到上游 %d 次，归属校验已失效", up.sessHits)
	}

	// 反向对照：同一个 id 由其属主来问必须通，否则红的可能只是路径或参数写错。
	h2, up2 := newHandlerWith(t, "", nil, res)
	if w := get(t, routerFor(h2, 3), "/mail/session?accountId=A3"); w.Code != http.StatusOK {
		t.Fatalf("owner: status = %d body=%s", w.Code, w.Body.String())
	}
	if up2.sessHits != 1 {
		t.Fatalf("owner sessHits = %d, want 1", up2.sessHits)
	}
}

func routerFor(h *Handler, userID int64) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) {
		if userID != 0 {
			auth.SetClaims(c, &auth.Claims{UserID: idgen.ID(userID), TenantID: idgen.ID(1)})
		}
		c.Next()
	})
	r.GET("/mail/session", h.Session)
	r.POST("/mail/jmap", h.Call)
	r.POST("/mail/blob/:accountId", h.Upload)
	r.GET("/mail/blob/:accountId/:blobId", h.Download)
	return r
}

var jmapGet = []byte(`{"using":["urn:ietf:params:jmap:mail"],"methodCalls":[["Email/get",{"accountId":"A1"},"c"]]}`)

func post(t *testing.T, r *gin.Engine, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)))
	return w
}

func get(t *testing.T, r *gin.Engine, path string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
	return w
}

// 属主放行；越权 403 且一次都不打上游。把 Handler 里的 resolve 归属校验删掉，
// 第二段必须变红——这条测试的牙齿就在这。
func TestCallOwnershipGate(t *testing.T) {
	h, up := newHandler(t, nil)
	if w := post(t, routerFor(h, 7), "/mail/jmap", string(jmapGet)); w.Code != http.StatusOK {
		t.Fatalf("owner: status = %d body=%s", w.Code, w.Body.String())
	}
	if up.jmapHits != 1 {
		t.Fatalf("owner: upstream hits = %d, want 1", up.jmapHits)
	}
	// 上游必须看到服务端注入的 Basic 凭据（实测数据面只认 Basic）：
	// 断言整个头而不是片段，这样代理哪天退回 Bearer 会立刻在这里变红。
	if !strings.Contains(tailOf(up.authSeen), basicHeader("u1@x.test:secret-7")) {
		t.Errorf("凭据没有以 Basic 形式由服务端注入: %v", up.authSeen)
	}

	h2, up2 := newHandler(t, nil)
	if w := post(t, routerFor(h2, 8), "/mail/jmap", string(jmapGet)); w.Code != http.StatusForbidden {
		t.Fatalf("foreign: status = %d, want 403 (body=%s)", w.Code, w.Body.String())
	}
	if up2.jmapHits != 0 {
		t.Fatalf("越权请求打到上游 %d 次，归属校验已失效", up2.jmapHits)
	}
}

func TestCallWithoutLoginIsUnauthorized(t *testing.T) {
	h, up := newHandler(t, nil)
	if w := post(t, routerFor(h, 0), "/mail/jmap", string(jmapGet)); w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
	if up.jmapHits != 0 {
		t.Fatalf("未登录请求打到上游 %d 次", up.jmapHits)
	}
}

// 管理面对象绝不能从数据面代理可达（删掉 ParseRequest 的判断，这条要红）。
func TestCallRefusesManagementPlane(t *testing.T) {
	// 两条都要试：只带 urn 的那条会被 using 检查兜住，只带方法名的才考验前缀守卫。
	bodies := []string{
		`{"using":["urn:stalwart:jmap"],"methodCalls":[["x:Domain/set",{"accountId":"A1"},"c"]]}`,
		`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[["x:Account/query",{"accountId":"A1"},"c"]]}`,
	}
	for _, body := range bodies {
		h, up := newHandler(t, nil)
		w := post(t, routerFor(h, 7), "/mail/jmap", body)
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403 (body=%s)", w.Code, body)
		}
		if up.jmapHits != 0 {
			t.Fatalf("管理面对象被转发到上游 %d 次", up.jmapHits)
		}
	}
}

// 浏览器只能拿到指向代理的 session；上游端点与凭据都不许外泄。
func TestSessionStripsUpstreamEndpoints(t *testing.T) {
	h, _ := newHandler(t, nil)
	w := get(t, routerFor(h, 7), "/mail/session?accountId=A1")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", w.Code, w.Body.String())
	}
	var env struct {
		Code int            `json:"code"`
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode: %v body=%s", err, w.Body.String())
	}
	if env.Data["apiUrl"] != ProxyAPIPath {
		t.Errorf("apiUrl 泄漏上游地址: %v", env.Data["apiUrl"])
	}
	for _, k := range []string{"eventSourceUrl", "webSocketUrl", "authenticationUrl", "refreshUrl"} {
		if _, ok := env.Data[k]; ok {
			t.Errorf("%s 不该下发给浏览器", k)
		}
	}
	if strings.Contains(w.Body.String(), "secret-") {
		t.Fatalf("凭据出现在响应体里: %s", w.Body.String())
	}
	// 客户端配置页要靠 imapHost/smtpHost；它们必须由代理按**部署配置的 base** 给出，
	// 否则前端只能退回「当前站点域名」，那是管理后台的主机，用户照抄必然连错机器。
	for _, k := range []string{"imapHost", "smtpHost"} {
		if env.Data[k] != "127.0.0.1" {
			t.Errorf("%s = %v, 期望来自配置 base 的主机名 127.0.0.1", k, env.Data[k])
		}
	}
	// 文档里任何绝对地址都要收敛成同源路径（实测 capabilities 与 publicUrls 里还藏着上游主机名）。
	if body := w.Body.String(); strings.Contains(body, "http://127.0.0.1") || strings.Contains(body, "https://127.0.0.1") {
		t.Fatalf("session 里还留着上游绝对地址: %s", body)
	}
	// 代理自己的附件上限必须下发：前端要在「上传之前」就拦，而不是让人传完 40MB 再收一条拒绝。
	if mb, ok := env.Data["maxAttachmentBytes"].(float64); !ok || mb != 1<<20 {
		t.Errorf("maxAttachmentBytes = %v, 期望代理配置的 %d 字节", env.Data["maxAttachmentBytes"], int64(1<<20))
	}
}

func TestUploadBlocksDangerousExtension(t *testing.T) {
	h, up := newHandler(t, func(name string) bool { return strings.HasSuffix(name, ".exe") })
	w := post(t, routerFor(h, 7), "/mail/blob/A1?type=application/x-msdownload&name=invoice.exe", "MZ...")
	if w.Code == http.StatusOK {
		t.Fatalf("危险扩展名被放行")
	}
	if up.uploadHits != 0 {
		t.Fatalf("被拦下的附件仍上传到上游 %d 次", up.uploadHits)
	}

	// 同一个文件名换个后缀要能过——证明拦截看的是后缀而不是全拦。
	h2, up2 := newHandler(t, func(name string) bool { return strings.HasSuffix(name, ".exe") })
	if w := post(t, routerFor(h2, 7), "/mail/blob/A1?type=text/plain&name=invoice.txt", "hi"); w.Code != http.StatusOK {
		t.Fatalf("正常附件被误拦: status=%d body=%s", w.Code, w.Body.String())
	}
	if up2.uploadHits != 1 {
		t.Fatalf("uploadHits = %d, want 1", up2.uploadHits)
	}
}

func TestDownloadStreamsThroughProxy(t *testing.T) {
	h, up := newHandler(t, nil)
	w := get(t, routerFor(h, 7), "/mail/blob/A1/b1?type=image/png&name=pic.png")
	if w.Code != http.StatusOK || w.Body.String() != "PNG" {
		t.Fatalf("download status=%d body=%q", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Content-Type"); got != "image/png" {
		t.Errorf("content-type 没透传: %q", got)
	}
	if up.dlHits != 1 {
		t.Fatalf("dlHits = %d", up.dlHits)
	}
}

// 附件的两个入口都是拿 **URL 里的 :accountId** 去换凭据的，所以归属判定必须和数据面
// 方法调用一样钉在这里：换成别人的 accountId 要 403，且一次都不许打上游。
// 少这一条闸，将来谁把 blob handler 里的 resolveOne 改成「按 accountId 直接查凭据」，
// 现有测试全绿，而跨账号读写附件的门就开了（越权判定被外包给上游 ACL 是不可接受的，
// 这条与 TestCallOwnershipGate 是同一个不变量的两个入口）。
func TestBlobRoutesEnforceOwnership(t *testing.T) {
	// 越权上传：403，且上游一次都没收到
	h, up := newHandler(t, nil)
	if w := post(t, routerFor(h, 8), "/mail/blob/A1?type=text/plain&name=a.txt", "hi"); w.Code != http.StatusForbidden {
		t.Fatalf("foreign upload: status = %d, want 403 (body=%s)", w.Code, w.Body.String())
	}
	if up.uploadHits != 0 {
		t.Fatalf("越权上传打到上游 %d 次，blob 归属校验已失效", up.uploadHits)
	}

	// 越权下载：同样 403，且不许把别人的 blob 流回来
	h2, up2 := newHandler(t, nil)
	w2 := get(t, routerFor(h2, 8), "/mail/blob/A1/b1?type=image/png&name=pic.png")
	if w2.Code != http.StatusForbidden {
		t.Fatalf("foreign download: status = %d, want 403 (body=%s)", w2.Code, w2.Body.String())
	}
	if up2.dlHits != 0 {
		t.Fatalf("越权下载打到上游 %d 次，blob 归属校验已失效", up2.dlHits)
	}
	if w2.Body.String() == "PNG" {
		t.Fatalf("越权下载把属主的 blob 内容回给了别人")
	}

	// 反向对照：同一路径换成属主必须通。没有这一半，上面两条红也可能是路由/参数写错了，
	// 而不是归属校验在起作用。
	h3, up3 := newHandler(t, nil)
	if w := post(t, routerFor(h3, 7), "/mail/blob/A1?type=text/plain&name=a.txt", "hi"); w.Code != http.StatusOK {
		t.Fatalf("owner upload: status = %d body=%s", w.Code, w.Body.String())
	}
	if up3.uploadHits != 1 {
		t.Fatalf("owner uploadHits = %d, want 1", up3.uploadHits)
	}
	if w := get(t, routerFor(h3, 7), "/mail/blob/A1/b1?type=image/png&name=pic.png"); w.Code != http.StatusOK || w.Body.String() != "PNG" {
		t.Fatalf("owner download: status = %d body=%q", w.Code, w.Body.String())
	}
	if up3.dlHits != 1 {
		t.Fatalf("owner dlHits = %d, want 1", up3.dlHits)
	}
}

// 实测：上游 session 自报的是**绝对地址，主机是 Stalwart 自己配置的 hostname**（如
// https://mail.local.test/jmap/）。代理只取它的 path，主机一律用部署时配置的 base。
// 两个方向都要钉住：
//   - 部署正确性：hostname 解析不到也必须能发信（这里若退回「照着 apiUrl 拨号」，
//     off-host.invalid 解析失败 → 状态不再是 200，本测试立刻红）。
//   - 凭据不外送：Basic 头只允许出现在配置的 base 上（假上游只统计自己收到的次数）。
func TestForeignAPIHostInSessionIsIgnored(t *testing.T) {
	h, up := newHandlerWithAPIHost(t, "http://off-host.invalid:9", nil)
	w := post(t, routerFor(h, 7), "/mail/jmap", string(jmapGet))
	if w.Code != http.StatusOK {
		t.Fatalf("代理照上游自报的主机拨号了（应只用 base+path）：status=%d body=%s", w.Code, w.Body.String())
	}
	if up.jmapHits != 1 {
		t.Fatalf("jmapHits = %d, want 1（配置的 base 应当收到这一次调用）", up.jmapHits)
	}
	for _, a := range up.authSeen {
		if a == "" {
			t.Fatal("假上游没看到 Authorization，说明这次调用没走 base")
		}
	}
}

// 上游给的 URL 模板若解析不出 path，绝不能退化成「原样拨号」：宁可不转发。
func TestUnparseableSessionURLIsDropped(t *testing.T) {
	const base = "http://base.invalid"
	for _, raw := range []any{nil, "", 1, "ftp://x/jmap", "://bad"} {
		if got := toTemplateOn(base, raw); got != "" {
			t.Errorf("toTemplateOn(%#v) = %q, 期望空串", raw, got)
		}
	}
	got := toTemplateOn(base, "https://mail.local.test/jmap/download/{accountId}/{blobId}/{name}?accept={type}")
	want := base + "/jmap/download/{accountId}/{blobId}/{name}?accept={type}"
	if got != want {
		t.Errorf("toTemplateOn 丢了主机以外的部分：\n got %q\nwant %q", got, want)
	}
}

// 没配 Stalwart 地址时不能 panic，也不能悄悄连到别处。
func TestMissingConfigurationFailsClosed(t *testing.T) {
	px := NewProxy("", &fakeResolver{creds: defaultCreds()}, Options{Timeout: time.Second})
	h := NewHandler(px, zap.NewNop())
	if w := post(t, routerFor(h, 7), "/mail/jmap", string(jmapGet)); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", w.Code)
	}
}

// 一个批处理里出现两把不同凭据的账号必须整条拒掉：
// 只校验第一个 accountId 等于把越权判定外包给上游 ACL。
func TestCallRefusesCrossAccountBatch(t *testing.T) {
	h, up := newHandler(t, nil)
	body := `{"using":["urn:ietf:params:jmap:mail"],"methodCalls":[` +
		`["Email/get",{"accountId":"A1"},"c"],` +
		`["Mailbox/query",{"accountId":"A3"},"d"]]}`
	w := post(t, routerFor(h, 7), "/mail/jmap", body)
	if w.Code == http.StatusOK {
		t.Fatalf("跨凭据批处理被放行")
	}
	if up.jmapHits != 0 {
		t.Fatalf("跨凭据请求打到上游 %d 次", up.jmapHits)
	}
}

// 同一把凭据下的多个账号是合法的（一期不切账号，但同一邮箱的不同方法要能过）。
func TestCallAllowsSameCredential(t *testing.T) {
	h, up := newHandler(t, nil)
	body := `{"using":["urn:ietf:params:jmap:mail"],"methodCalls":[` +
		`["Email/get",{"accountId":"A1"},"c"],` +
		`["Mailbox/query",{"accountId":"A2"},"d"]]}`
	if w := post(t, routerFor(h, 7), "/mail/jmap", body); w.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", w.Code, w.Body.String())
	}
	if up.jmapHits != 1 {
		t.Fatalf("jmapHits = %d, want 1", up.jmapHits)
	}
}

// 长度未知的分块上传必须拒：LimitReader 只会截短而不报错，等于静默上传半截附件。
func TestUploadRefusesUnknownLength(t *testing.T) {
	h, up := newHandler(t, nil)
	r := routerFor(h, 7)
	req := httptest.NewRequest(http.MethodPost, "/mail/blob/A1?type=text/plain&name=a.txt", strings.NewReader("hi"))
	req.ContentLength = -1
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code == http.StatusOK {
		t.Fatalf("分块上传被放行，会静默截断")
	}
	if up.uploadHits != 0 {
		t.Fatalf("被拒的上传仍打到了上游 %d 次", up.uploadHits)
	}
}

// 五种拒因必须给五种说法。以前它们共用 error.bad_request 一句话，
// 用户分不清「该改文件名」「该压缩」「该重选文件」，而这三件事的补救完全不同。
func TestUploadRefusalsHaveDistinctReasons(t *testing.T) {
	type probe struct {
		label      string
		target     string
		body       string
		unknownLen bool
	}
	cases := []probe{
		{"缺文件类型", "/mail/blob/A1?name=a.txt", "hi", false},
		{"类型被策略拦截", "/mail/blob/A1?type=text/plain&name=invoice.exe", "hi", false},
		{"分块无长度", "/mail/blob/A1?type=text/plain&name=a.txt", "hi", true},
		{"空文件", "/mail/blob/A1?type=text/plain&name=a.txt", "", false},
		{"超过上限", "/mail/blob/A1?type=text/plain&name=a.txt", strings.Repeat("a", 2<<20), false},
	}

	seen := map[string]string{}
	for _, p := range cases {
		h, up := newHandler(t, func(n string) bool { return strings.HasSuffix(n, ".exe") })
		req := httptest.NewRequest(http.MethodPost, p.target, strings.NewReader(p.body))
		if p.unknownLen {
			req.ContentLength = -1
		}
		w := httptest.NewRecorder()
		routerFor(h, 7).ServeHTTP(w, req)
		if w.Code == http.StatusOK {
			t.Fatalf("%s：本该被拒却放行了", p.label)
		}
		if up.uploadHits != 0 {
			t.Fatalf("%s：被拒的附件还是传到了上游 %d 次", p.label, up.uploadHits)
		}
		msg := w.Body.String()
		if strings.Contains(msg, "error.bad_request") && !strings.Contains(msg, "attachment") {
			t.Fatalf("%s：还在用笼统的 error.bad_request，正文 %s", p.label, msg)
		}
		if prev, dup := seen[msg]; dup {
			t.Fatalf("%s 与「%s」的响应一模一样（%s）：这几种原因没法区分", p.label, prev, msg)
		}
		seen[msg] = p.label
	}
	if len(seen) != len(cases) {
		t.Fatalf("期望 %d 种不同的拒绝响应，实际 %d 种", len(cases), len(seen))
	}
}

type fakePicker struct {
	id  string
	err error
}

func (f fakePicker) FirstAccountFor(context.Context, int64) (string, error) { return f.id, f.err }

func newHandlerWithPicker(t *testing.T, pk AccountPicker) (*Handler, *upstream) {
	t.Helper()
	up := &upstream{}
	srv := httptest.NewServer(up.mux())
	t.Cleanup(srv.Close)
	up.apiHost = strings.TrimRight(srv.URL, "/")
	px := NewProxy(srv.URL, &fakeResolver{creds: defaultCreds()}, Options{
		Timeout: 5 * time.Second,
		MaxCall: 1 << 20,
		MaxBlob: 1 << 20,
		Picker:  pk,
	})
	return NewHandler(px, zap.NewNop()), up
}

// 前端进邮箱时不知道 accountId；省略参数时应落到该用户的默认邮箱，而不是 400。
func TestSessionWithoutAccountIDUsesPicker(t *testing.T) {
	h, _ := newHandlerWithPicker(t, fakePicker{id: "A1"})
	w := get(t, routerFor(h, 7), "/mail/session")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), ProxyAPIPath) {
		t.Errorf("apiUrl 没被改写: %s", w.Body.String())
	}
}

// 用户名下没有邮箱时不能放行成「用别人的凭据试一把」。
func TestSessionWithoutMailboxIsRefused(t *testing.T) {
	h, up := newHandlerWithPicker(t, fakePicker{err: ErrNotOwned})
	w := get(t, routerFor(h, 7), "/mail/session")
	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", w.Code)
	}
	if len(up.authSeen) != 0 {
		t.Fatalf("没邮箱却去打了上游: %v", up.authSeen)
	}

	h2, _ := newHandlerWithPicker(t, nil)
	if w := get(t, routerFor(h2, 7), "/mail/session"); w.Code != http.StatusBadRequest {
		t.Fatalf("无 picker 且无 accountId 应 400，得到 %d", w.Code)
	}

	// 「你没绑定邮箱」与「查询失败/越权」必须是两句话：前者说的是调用者自己，
	// 可以直接告诉他下一步；后者不许借这句文案泄露任何别人的存在性。
	h3, _ := newHandlerWithPicker(t, fakePicker{err: ErrNoMailbox})
	if w3 := get(t, routerFor(h3, 7), "/mail/session"); !strings.Contains(w3.Body.String(), "error.no_mailbox_bound") {
		t.Errorf("没绑定邮箱应回可执行的那句，实际 %s", w3.Body.String())
	}
	if strings.Contains(w.Body.String(), "no_mailbox_bound") {
		t.Errorf("picker 报别的错却被标成「没绑定邮箱」：%s", w.Body.String())
	}
}

func tailOf(list []string) string {
	if len(list) == 0 {
		return ""
	}
	return list[len(list)-1]
}
