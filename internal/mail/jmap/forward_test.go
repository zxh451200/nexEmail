package jmap

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
)

// 这两条测的是 forward 的一个老毛病：先把上游状态码写出去、再拷 body。
// 一旦 body 读失败，客户端拿到的是「200 + 半截/空 body」——它会当成一次正常回包。
// 现在先探一个字节再落状态码：读不出来就 502，读得出来照常透传。

type errBody struct{}

func (errBody) Read([]byte) (int, error) { return 0, errors.New("upstream body boom") }
func (errBody) Close() error             { return nil }

type stubTransport struct {
	status int
	body   io.ReadCloser
}

func (s stubTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: s.status,
		Header:     http.Header{"Content-Type": {"application/json"}},
		Body:       s.body,
	}, nil
}

func serveForward(t *testing.T, tr http.RoundTripper) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	px := NewProxy("http://upstream.invalid", nil, Options{Timeout: time.Second, MaxCall: 1 << 20, MaxBlob: 1 << 20})
	px.hc = &http.Client{Transport: tr}
	h := NewHandler(px, zap.NewNop())
	r := gin.New()
	r.GET("/x", func(c *gin.Context) {
		req, err := http.NewRequest(http.MethodGet, "http://upstream.invalid/jmap/session", nil)
		if err != nil {
			t.Fatal(err)
		}
		h.forward(c, req)
	})
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/x", nil))
	return w
}

func TestForwardUnreadableBodyIs502(t *testing.T) {
	w := serveForward(t, stubTransport{status: 200, body: errBody{}})
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("上游 body 读不出来时不能回 %d（会把半截响应当成功），期望 502", w.Code)
	}
	if strings.Contains(w.Body.String(), "upstream body boom") {
		t.Fatalf("上游错误原文不该出现在响应里：%s", w.Body.String())
	}
}

func TestForwardPassesReadableBodyThrough(t *testing.T) {
	const payload = `{"methodResponses":[]}`
	w := serveForward(t, stubTransport{status: 200, body: io.NopCloser(strings.NewReader(payload))})
	if w.Code != http.StatusOK {
		t.Fatalf("正常响应应当照常透传，实际 %d", w.Code)
	}
	if w.Body.String() != payload {
		t.Fatalf("body 被改动了：%q", w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type 应当透传，实际 %q", ct)
	}
}
