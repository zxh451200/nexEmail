// Package scim 是 Stalwart 的 SCIM v2 客户端：把 NexAdmin 用户目录的变化同步成邮件服务器上的账号状态。
//
// 与 internal/mail/stalwart 分开，是因为那边是 Stalwart 私有的 x: 管理对象（0.x schema 会漂），
// 这边是标准 SCIM 协议。两边的共同纪律：管理密钥只出现在请求头，绝不进日志、错误串或响应。
package scim

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"nexemail/internal/mail/settings"
)

// UsersPath 是 Stalwart 文档里的 SCIM 用户端点。
const UsersPath = "/scim/v2/Users"

var (
	// ErrDisabled 表示没配服务地址或管理密钥：目录同步静默跳过，而不是每个事件都报错。
	ErrDisabled = errors.New("scim: 服务未配置")
	// ErrNoPrincipal 表示 SCIM 里找不到该账号（可能从未开通，或已被人工删除）。
	ErrNoPrincipal = errors.New("scim: 目录里没有该账号")
)

// User 是同步过去的最小画像。Emails 为空时 UserName 必须是完整地址（Stalwart 用邮箱登录）。
type User struct {
	UserName    string
	DisplayName string
	Emails      []string
	Active      bool
}

type Client struct {
	base string
	key  string
	hc   *http.Client
}

func New(cfg *settings.Config) *Client {
	base := ""
	key := ""
	timeout := 15 * time.Second
	if cfg != nil {
		base = strings.TrimRight(cfg.StalwartURL(), "/")
		key = cfg.AdminKey()
		if d := cfg.Timeout(); d > 0 {
			timeout = d
		}
	}
	return &Client{base: base, key: key, hc: &http.Client{Timeout: timeout}}
}

// Ready 报告配置是否齐备。
func (c *Client) Ready() bool { return c != nil && c.base != "" && c.key != "" }

// find 按 userName 精确查一个 principal 的 id。找不到返回空串（不是错误）。
func (c *Client) find(ctx context.Context, userName string) (string, error) {
	q := url.Values{"filter": []string{fmt.Sprintf(`userName eq %q`, userName)}}
	var out struct {
		TotalResults int `json:"totalResults"`
		Resources    []struct {
			ID string `json:"id"`
		} `json:"resources"`
	}
	if err := c.do(ctx, http.MethodGet, c.base+UsersPath+"?"+q.Encode(), nil, &out); err != nil {
		return "", err
	}
	for _, r := range out.Resources {
		if r.ID != "" {
			return r.ID, nil
		}
	}
	return "", nil
}

// Upsert 存在则整体替换（PUT），不存在则创建（POST）。幂等，可安全重试。
func (c *Client) Upsert(ctx context.Context, u User) error {
	if !c.Ready() {
		return ErrDisabled
	}
	if strings.TrimSpace(u.UserName) == "" {
		return errors.New("scim: userName 为空")
	}
	body := map[string]any{
		"schemas":  []string{"urn:ietf:params:scim:schemas:core:2.0:User"},
		"userName": u.UserName,
		"active":   u.Active,
	}
	if u.DisplayName != "" {
		body["displayName"] = u.DisplayName
	}
	if len(u.Emails) > 0 {
		body["emails"] = scimEmails(u.Emails)
	}
	id, err := c.find(ctx, u.UserName)
	if err != nil {
		return err
	}
	if id == "" {
		return c.do(ctx, http.MethodPost, c.base+UsersPath, body, nil)
	}
	body["id"] = id
	return c.do(ctx, http.MethodPut, c.base+UsersPath+"/"+url.PathEscape(id), body, nil)
}

// SetActive 改一个已存在 principal 的启用状态；账号不存在时返回 ErrNoPrincipal，
// 让调用方决定是建号还是结案，而不是在这里悄悄造一个空账号。
func (c *Client) SetActive(ctx context.Context, userName string, active bool) error {
	if !c.Ready() {
		return ErrDisabled
	}
	id, err := c.find(ctx, userName)
	if err != nil {
		return err
	}
	if id == "" {
		return ErrNoPrincipal
	}
	patch := map[string]any{
		"schemas": []string{"urn:ietf:params:scim:api:messages:2.0:PatchOp"},
		"Operations": []any{
			map[string]any{"op": "replace", "path": "active", "value": active},
		},
	}
	return c.do(ctx, http.MethodPatch, c.base+UsersPath+"/"+url.PathEscape(id), patch, nil)
}

func (c *Client) do(ctx context.Context, method, endpoint string, body any, out any) error {
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, rdr)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Content-Type", "application/scim+json")
	req.Header.Set("Accept", "application/scim+json")

	resp, err := c.hc.Do(req)
	if err != nil {
		// 不带出 err.Error()：里面可能含 URL（含 query），只给方法与状态。
		return fmt.Errorf("scim: %s 请求失败", method)
	}
	defer resp.Body.Close()
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 400 {
		return &Error{Method: method, Status: resp.StatusCode, Detail: scimDetail(payload)}
	}
	if out != nil && len(payload) > 0 {
		if err := json.Unmarshal(payload, out); err != nil {
			return fmt.Errorf("scim: 响应不是合法 JSON（%s %d）", method, resp.StatusCode)
		}
	}
	return nil
}

func scimEmails(emails []string) []any {
	out := make([]any, 0, len(emails))
	for _, e := range emails {
		out = append(out, map[string]any{"value": e, "type": "work", "primary": len(out) == 0})
	}
	return out
}

// scimDetail 只取 SCIM 错误里的 detail/status，绝不回吐整个响应体（里面可能有账号画像）。
func scimDetail(payload []byte) string {
	var e struct {
		Detail string `json:"detail"`
		Status string `json:"status"`
	}
	if json.Unmarshal(payload, &e) == nil && e.Detail != "" {
		return truncate(e.Detail)
	}
	return ""
}

func truncate(s string) string {
	s = strings.ReplaceAll(strings.TrimSpace(s), "\n", " ")
	if len(s) > 180 {
		return s[:180] + "…"
	}
	return s
}

// Error 是上游返回的 HTTP 错误，不带管理密钥。
type Error struct {
	Method string
	Status int
	Detail string
}

func (e *Error) Error() string {
	if e.Detail == "" {
		return fmt.Sprintf("scim: %s 失败（HTTP %d）", e.Method, e.Status)
	}
	return fmt.Sprintf("scim: %s 失败（HTTP %d）：%s", e.Method, e.Status, e.Detail)
}
