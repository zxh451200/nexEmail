package ai

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	coreai "nexemail/core/ai"
	"nexemail/core/auth"
)

const key = "sk-module-SECRET-987"

func engine(t *testing.T, cfg coreai.Config) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	e := gin.New()
	e.Use(func(c *gin.Context) { auth.SetClaims(c, &auth.Claims{UserID: 5, TenantID: 1, Super: true}) })
	gw := coreai.NewGateway(func(context.Context) (coreai.Config, error) { return cfg, nil }, nil, time.UTC)
	h := &handler{gw: gw}
	g := e.Group("/ai")
	g.GET("/status", h.status)
	g.POST("/filter", h.filter)
	g.POST("/translate", h.translate)
	return e
}

func do(e *gin.Engine, method, path, body string) (int, map[string]any, string) {
	w := httptest.NewRecorder()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	e.ServeHTTP(w, r)
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m, w.Body.String()
}

func TestDisabledReturnsReason(t *testing.T) {
	e := engine(t, coreai.Config{Enabled: false, BaseURL: "https://x.example.com/v1", APIKey: key, Model: "m"})
	code, m, raw := do(e, "GET", "/ai/status", "")
	if code != 200 || m["data"].(map[string]any)["enabled"] != false {
		t.Fatalf("status: %d %s", code, raw)
	}
	for _, p := range []struct{ path, body string }{
		{"/ai/filter", `{"scope":"user","text":"x"}`},
		{"/ai/translate", `{"text":"a","from":"en","to":"zh","format":"text"}`},
	} {
		code, m, raw := do(e, "POST", p.path, p.body)
		if code != 503 || m["reason"] != "AI_DISABLED" || m["code"] != float64(503) {
			t.Fatalf("%s: %d %s", p.path, code, raw)
		}
		if strings.Contains(raw, key) {
			t.Fatal("key leaked")
		}
	}
}

func TestStatusNeverReturnsKey(t *testing.T) {
	up := httptest.NewServer(http.NotFoundHandler())
	defer up.Close()
	e := engine(t, coreai.Config{Enabled: true, BaseURL: up.URL, APIKey: key, Model: "qwen-plus"})
	code, m, raw := do(e, "GET", "/ai/status", "")
	d, _ := m["data"].(map[string]any)
	if code != 200 || d["enabled"] != true || d["model"] != "qwen-plus" || len(d) != 2 || strings.Contains(raw, key) || strings.Contains(raw, up.URL) {
		t.Fatalf("status: %d %s", code, raw)
	}
}

func TestTranslateAndUpstreamFailure(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "fail") {
			http.Error(w, "upstream blew up: "+key, 500)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": `{"items":["你好 ⟦0⟧"]}`}, "finish_reason": "stop"}}})
	}))
	defer up.Close()
	ok := engine(t, coreai.Config{Enabled: true, BaseURL: up.URL, APIKey: key, Model: "m"})
	code, m, raw := do(ok, "POST", "/ai/translate", `{"text":"Hello {name}","from":"en","to":"zh","format":"text"}`)
	if code != 200 || m["data"].(map[string]any)["text"] != "你好 {name}" {
		t.Fatalf("translate: %d %s", code, raw)
	}
	bad := engine(t, coreai.Config{Enabled: true, BaseURL: up.URL + "/fail", APIKey: key, Model: "m"})
	code, m, raw = do(bad, "POST", "/ai/filter", `{"scope":"user","text":"x"}`)
	if code != 502 || m["reason"] != nil || strings.Contains(raw, key) || strings.Contains(raw, "blew up") {
		t.Fatalf("upstream failure: %d %s", code, raw)
	}
	if code, _, _ := do(ok, "POST", "/ai/translate", `{"text":"a","from":"en","to":"zh","format":"pdf"}`); code != 400 {
		t.Fatalf("bad format code = %d", code)
	}
}
