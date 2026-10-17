// Package stalwart 是本仓库与 Stalwart Mail Server 0.16.x 的私有 JMAP 管理 schema 的唯一接触点。
//
// 所有 x:Domain / x:Account / x:AppPassword 的请求体构造与响应体解析都只写在这个包里（见 admin.go）；
// Stalwart 的 0.x schema 会漂移，升级时只改这里，业务模块（internal/modules/*）不感知字段细节。
package stalwart

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"go.uber.org/zap"

	"nexemail/internal/mail/settings"
)

// JMAP 扩展 urn：管理面对象（x:*）都在这套 urn 之下。
const (
	urnCore     = "urn:ietf:params:jmap:core"
	urnStalwart = "urn:stalwart:jmap"
)

// maxResponse 是单次响应读取上限，避免异常大包打爆内存。
const maxResponse = 4 << 20

// Client 是 Stalwart 管理面客户端（单入口 POST {base}/api）。
type Client struct {
	baseURL  string
	adminKey string // 只在请求头里出现；不写日志、不进错误串
	hc       *http.Client
	timeout  time.Duration
	log      *zap.Logger
}

// New 用邮箱配置创建客户端。配置不全时客户端仍可用，调用 Call 会返回 settings.ErrNotConfigured。
func New(cfg *settings.Config) *Client {
	if cfg == nil {
		cfg = settings.Defaults()
	}
	c := &Client{
		baseURL:  strings.TrimRight(cfg.URL, "/"),
		adminKey: cfg.AdminKey(),
		timeout:  cfg.Timeout(),
		hc:       &http.Client{Timeout: cfg.Timeout()},
		log:      zap.NewNop(),
	}
	return c
}

// WithLogger 挂上 zap logger（只记 object 名、method 名、HTTP 状态码、RFC 7807 的 title/detail）。
func (c *Client) WithLogger(l *zap.Logger) *Client {
	if l != nil {
		c.log = l
	}
	return c
}

// BaseURL 返回 Stalwart 的 base URL（不含密钥，可以安全出现在诊断信息里）。
func (c *Client) BaseURL() string { return c.baseURL }

// Ready 报告部署级配置是否齐备。
func (c *Client) Ready() bool {
	return c.baseURL != "" && c.adminKey != ""
}

// envelope 是 JMAP 请求体。
type envelope struct {
	Using       []string `json:"using"`
	MethodCalls any      `json:"methodCalls"`
}

// Error 是上游返回的错误（HTTP 非 2xx 的 RFC 7807 体，或 2xx 里的 JMAP method error）。
// 只带白名单字段：title / detail / type / status，绝不带上原始响应体（创建应用专用口令时
// 响应体里就含明文口令）。
type Error struct {
	Status int    // HTTP 状态码
	Method string // 出错的方法名，如 x:Account/set
	Type   string // RFC 7807 的 type / JMAP 错误名
	Title  string
	Detail string
}

func (e *Error) Error() string {
	var b strings.Builder
	b.WriteString("stalwart: ")
	if e.Method != "" {
		b.WriteString(e.Method)
		b.WriteString(": ")
	}
	if e.Title != "" {
		b.WriteString(e.Title)
	} else if e.Type != "" {
		b.WriteString(e.Type)
	} else {
		fmt.Fprintf(&b, "http %d", e.Status)
	}
	if d := clip(e.Detail); d != "" {
		b.WriteString(" (")
		b.WriteString(d)
		b.WriteString(")")
	}
	if e.Status != 0 {
		fmt.Fprintf(&b, " [http %d]", e.Status)
	}
	return b.String()
}

// IsNotFound 报告错误是否是「对象不存在」（用于把 ensure 流程走成创建）。
func (e *Error) IsNotFound() bool {
	if e == nil {
		return false
	}
	s := strings.ToLower(e.Type + " " + e.Title + " " + e.Detail)
	return e.Status == http.StatusNotFound || strings.Contains(s, "notfound") || strings.Contains(s, "not-found") ||
		strings.Contains(s, "not found") || strings.Contains(s, "unknownmethod") || strings.Contains(s, "no such")
}

// Call 组装 JMAP 信封并 POST {base}/api。
// 返回原始响应体与 HTTP 状态码；非 2xx 时同时返回解析出的 *Error。
// 日志只记方法名与状态码，不记 Authorization 头、不记响应体。
func (c *Client) Call(ctx context.Context, methodCalls any) (body []byte, statusCode int, err error) {
	if !c.Ready() {
		return nil, 0, settings.ErrNotConfigured
	}
	if ctx == nil {
		ctx = context.Background()
	}
	payload, err := json.Marshal(envelope{Using: []string{urnCore, urnStalwart}, MethodCalls: methodCalls})
	if err != nil {
		return nil, 0, fmt.Errorf("stalwart: 编码请求失败: %w", err)
	}
	callCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, c.baseURL+"/api", bytes.NewReader(payload))
	if err != nil {
		return nil, 0, fmt.Errorf("stalwart: 构造请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.adminKey)

	resp, err := c.hc.Do(req)
	if err != nil {
		// err 里只含 URL 与传输层信息，不含请求头。
		c.log.Warn("stalwart: 请求失败", zap.String("url", c.baseURL+"/api"), zap.Error(err))
		return nil, 0, fmt.Errorf("stalwart: 请求失败: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse))
	if err != nil {
		return nil, resp.StatusCode, fmt.Errorf("stalwart: 读取响应失败: %w", err)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return raw, resp.StatusCode, nil
	}

	ae := parseProblem(resp.StatusCode, raw)
	c.log.Warn("stalwart: 调用失败",
		zap.Int("status", resp.StatusCode),
		zap.String("object", ae.Method),
		zap.String("title", ae.Title),
		zap.String("detail", clip(ae.Detail)))
	return raw, resp.StatusCode, ae
}

// parseProblem 宽容解析 RFC 7807 错误体：字段缺失也不 panic，只留空。
func parseProblem(status int, raw []byte) *Error {
	e := &Error{Status: status}
	var p struct {
		Type   string `json:"type"`
		Title  string `json:"title"`
		Detail string `json:"detail"`
		Status int    `json:"status"`
	}
	if json.Unmarshal(raw, &p) == nil {
		e.Type = p.Type
		e.Title = p.Title
		e.Detail = p.Detail
		if p.Status != 0 {
			e.Status = p.Status
		}
	}
	if e.Type == "" && e.Title == "" {
		// 不是 RFC 7807：只保留状态码，不回吐原始体（可能含口令）。
		e.Title = fmt.Sprintf("upstream error %d", status)
	}
	return e
}

func clip(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= 300 {
		return s
	}
	if r := []rune(s); len(r) > 300 {
		return string(r[:300]) + "…"
	}
	return s
}
