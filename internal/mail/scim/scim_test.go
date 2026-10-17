package scim

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"nexemail/internal/mail/settings"
)

const testKey = "super-secret-admin-key"

// fakeSCIM 记录收到的请求，模拟「按 userName 查 -> 有则改、无则建」。
type fakeSCIM struct {
	existing map[string]string // userName -> id
	calls    []string
	authSeen []string
	bodies   []string
	lastFlag *bool
}

func (f *fakeSCIM) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(UsersPath, func(w http.ResponseWriter, r *http.Request) {
		f.calls = append(f.calls, r.Method)
		f.authSeen = append(f.authSeen, r.Header.Get("Authorization"))
		body, _ := io.ReadAll(r.Body)
		f.bodies = append(f.bodies, string(body))
		switch r.Method {
		case http.MethodGet:
			name := r.URL.Query().Get("filter")
			for user, id := range f.existing {
				if strings.Contains(name, `"`+user+`"`) {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"totalResults": 1,
						"resources":    []any{map[string]any{"id": id}},
					})
					return
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"totalResults": 0, "resources": []any{}})
		case http.MethodPost:
			f.created(w, body)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	})
	mux.HandleFunc(UsersPath+"/", func(w http.ResponseWriter, r *http.Request) {
		f.calls = append(f.calls, r.Method)
		f.authSeen = append(f.authSeen, r.Header.Get("Authorization"))
		body, _ := io.ReadAll(r.Body)
		f.bodies = append(f.bodies, string(body))
		if r.Method == http.MethodPatch && f.lastFlag != nil {
			var p struct {
				Operations []struct {
					Path  string `json:"path"`
					Value any    `json:"value"`
				} `json:"Operations"`
			}
			_ = json.Unmarshal(body, &p)
			if len(p.Operations) > 0 {
				if v, ok := p.Operations[0].Value.(bool); ok {
					*f.lastFlag = v
				}
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	return mux
}

func (f *fakeSCIM) created(w http.ResponseWriter, body []byte) {
	var u map[string]any
	_ = json.Unmarshal(body, &u)
	id := "prin-new"
	if name, ok := u["userName"].(string); ok {
		f.existing[name] = id
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"id": id})
}

// clientFor 用真实装配路径造客户端：环境变量 → settings.Load(nil) → scim.New。
// （settings.Load 在 db==nil 时只读环境变量，正是部署形态。）
func clientFor(t *testing.T, f *fakeSCIM) *Client {
	t.Helper()
	srv := httptest.NewServer(f.handler())
	t.Cleanup(srv.Close)
	t.Setenv("NEXADMIN_MAIL_URL", srv.URL)
	t.Setenv("NEXADMIN_MAIL_ADMIN_KEY", testKey)
	cfg, err := settings.Load(nil)
	if err != nil {
		t.Fatalf("settings.Load: %v", err)
	}
	c := New(cfg)
	c.hc.Timeout = 5 * time.Second
	return c
}

func TestUpsertCreatesWhenMissing(t *testing.T) {
	f := &fakeSCIM{existing: map[string]string{}}
	c := clientFor(t, f)
	if err := c.Upsert(context.Background(), User{UserName: "new@x.example", DisplayName: "New", Active: true}); err != nil {
		t.Fatal(err)
	}
	if !contains(f.calls, http.MethodGet) || !contains(f.calls, http.MethodPost) {
		t.Fatalf("期望先查后建，实际调用 %v", f.calls)
	}
	if f.existing["new@x.example"] == "" {
		t.Fatal("POST 没落到假上游")
	}
	if !strings.Contains(f.bodies[len(f.bodies)-1], `"userName":"new@x.example"`) {
		t.Errorf("POST 请求体缺 userName: %s", f.bodies[len(f.bodies)-1])
	}
}

func TestUpsertReplacesWhenPresent(t *testing.T) {
	f := &fakeSCIM{existing: map[string]string{"eve@x.example": "prin-9"}}
	c := clientFor(t, f)
	if err := c.Upsert(context.Background(), User{UserName: "eve@x.example", Active: false}); err != nil {
		t.Fatal(err)
	}
	if !contains(f.calls, http.MethodPut) {
		t.Fatalf("已存在的账号应走 PUT，实际 %v", f.calls)
	}
	if contains(f.calls, http.MethodPost) {
		t.Fatal("已存在的账号不该再 POST 建号")
	}
}

func TestSetActiveUnknownPrincipalIsNotSilent(t *testing.T) {
	f := &fakeSCIM{existing: map[string]string{}}
	c := clientFor(t, f)
	err := c.SetActive(context.Background(), "ghost@x.example", false)
	if !errors.Is(err, ErrNoPrincipal) {
		t.Fatalf("查不到账号必须报 ErrNoPrincipal，得到 %v", err)
	}
	// 只有 GET，没有任何写请求：不能悄悄建号
	if len(f.calls) != 1 || f.calls[0] != http.MethodGet {
		t.Fatalf("calls = %v", f.calls)
	}
}

func TestSetActiveFlipsFlag(t *testing.T) {
	flag := true
	f := &fakeSCIM{existing: map[string]string{"bob@x.example": "prin-3"}, lastFlag: &flag}
	c := clientFor(t, f)
	if err := c.SetActive(context.Background(), "bob@x.example", false); err != nil {
		t.Fatal(err)
	}
	if flag {
		t.Fatal("PATCH 没把 active 改成 false")
	}
}

// 上游 4xx 时，错误串里绝不能出现管理密钥。
func TestErrorNeverLeaksAdminKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"detail":"forbidden by policy"}`)
			return
		}
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer srv.Close()
	t.Setenv("NEXADMIN_MAIL_URL", srv.URL)
	t.Setenv("NEXADMIN_MAIL_ADMIN_KEY", testKey)
	cfg, err := settings.Load(nil)
	if err != nil {
		t.Fatalf("settings.Load: %v", err)
	}
	c := New(cfg)
	err = c.SetActive(context.Background(), "a@x.example", false)
	if err == nil {
		t.Fatal("403 必须报错")
	}
	if strings.Contains(err.Error(), testKey) {
		t.Fatalf("错误串泄漏管理密钥: %v", err)
	}
	if !strings.Contains(err.Error(), "forbidden by policy") {
		t.Logf("错误里没带上游 detail: %v", err)
	}
}

// 没配服务时不能真的发请求，也不能让每个事件都刷错误日志。
func TestDisabledClientShortCircuits(t *testing.T) {
	c := New(nil)
	if c.Ready() {
		t.Fatal("空配置不该 Ready")
	}
	if err := c.SetActive(context.Background(), "a@x.example", true); !errors.Is(err, ErrDisabled) {
		t.Fatalf("未配置应返回 ErrDisabled，得到 %v", err)
	}
	if err := c.Upsert(context.Background(), User{UserName: "a@x.example"}); !errors.Is(err, ErrDisabled) {
		t.Fatalf("未配置 Upsert 应返回 ErrDisabled，得到 %v", err)
	}
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
