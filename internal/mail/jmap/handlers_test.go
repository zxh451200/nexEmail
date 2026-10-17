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
		u.authSeen = append(u.authSeen, r.Header.Get("Authorization"))
		_ = json.NewEncoder(w).Encode(doc())
	})
	mux.HandleFunc("/jmap", func(w http.ResponseWriter, r *http.Request) {
		u.jmapHits++
		if r.Header.Get("Authorization") != "Bearer secret-7" {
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
	up := &upstream{}
	srv := httptest.NewServer(up.mux())
	t.Cleanup(srv.Close)
	if apiHostOverride == "" {
		up.apiHost = strings.TrimRight(srv.URL, "/")
	} else {
		up.apiHost = apiHostOverride
	}

	px := NewProxy(srv.URL, &fakeResolver{creds: defaultCreds()}, Options{
		Timeout: 5 * time.Second,
		MaxCall: 1 << 20,
		MaxBlob: 1 << 20,
		Blocked: blocked,
	})
	return NewHandler(px, zap.NewNop()), up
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
	if strings.Contains(tailOf(up.authSeen), "secret-") == false {
		t.Errorf("凭据没有由服务端注入: %v", up.authSeen)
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

// 上游 session 自报的端点指向别处时，代理必须拒绝（同主机校验是凭据不外送的前提）。
func TestForwardRefusesOffHostTarget(t *testing.T) {
	h, up := newHandlerWithAPIHost(t, "http://off-host.invalid:9", nil)
	w := post(t, routerFor(h, 7), "/mail/jmap", string(jmapGet))
	if w.Code == http.StatusOK {
		t.Fatalf("跨主机端点被转发，同主机校验已失效")
	}
	if up.jmapHits != 0 {
		t.Fatalf("跨主机目标被命中 %d 次", up.jmapHits)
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
}

func tailOf(list []string) string {
	if len(list) == 0 {
		return ""
	}
	return list[len(list)-1]
}
