// Package stalwart 是本仓库与 Stalwart Mail Server 0.16.x 的私有 JMAP 管理 schema 的唯一接触点。
//
// 所有 x:Domain / x:Account / x:AppPassword 的请求体构造与响应体解析都只写在这个包里（见 admin.go）；
// Stalwart 的 0.x schema 会漂移，升级时只改这里，业务模块（internal/modules/*）不感知字段细节。
package stalwart

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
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

// APIPath 是管理面的入口。实测（Stalwart 0.16.26）管理面对象走 JMAP 主入口 /jmap/，
// POST {base}/api 返回 404 —— 早先按旧文档写的 /api 是错的。
const APIPath = "/jmap/"

// Client 是 Stalwart 管理面客户端（单入口 POST {base}/jmap/）。
type Client struct {
	baseURL   string
	adminKey  string // Bearer token（能拿到 API key 时用）
	adminUser string // Basic 用户名（社区版实测拿不到 API key 时的路径）
	adminPass string // Basic 口令；三者都只在请求头里出现，不写日志、不进错误串
	hc        *http.Client
	timeout   time.Duration
	log       *zap.Logger
}

// New 用邮箱配置创建客户端。配置不全时客户端仍可用，调用 Call 会返回 settings.ErrNotConfigured。
func New(cfg *settings.Config) *Client {
	if cfg == nil {
		cfg = settings.Defaults()
	}
	c := &Client{
		baseURL:   trimAdminBase(cfg.StalwartURL()),
		adminKey:  cfg.AdminKey(),
		adminUser: cfg.AdminUser(),
		adminPass: cfg.AdminPassword(),
		timeout:   cfg.Timeout(),
		hc:        &http.Client{Timeout: cfg.Timeout()},
		log:       zap.NewNop(),
	}
	return c
}

// trimAdminBase 规范化 base，并剥掉 URL 里可能自带的 userinfo：
// 凭据有独立的配置项，写在 URL 里会连同日志与请求目标一起把管理口令带出去
// （Go 只打码它自己 url.Error 里的串，这里是手拼的字符串，没人兜底）。
func trimAdminBase(raw string) string {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	u.User = nil
	return strings.TrimRight(u.String(), "/")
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

// Ready 报告部署级配置是否齐备：base URL + 至少一种管理面凭据。
func (c *Client) Ready() bool {
	return c.baseURL != "" && (c.adminKey != "" || (c.adminUser != "" && c.adminPass != ""))
}

// authHeader 拼出上游鉴权头：有 API key 用 Bearer，否则用 Basic（社区版实测路径）。
// 返回值只进请求头，绝不允许写日志或错误串。
func (c *Client) authHeader() string {
	if c.adminKey != "" {
		return "Bearer " + c.adminKey
	}
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(c.adminUser+":"+c.adminPass))
}

// envelope 是 JMAP 请求体。
type envelope struct {
	Using       []string `json:"using"`
	MethodCalls any      `json:"methodCalls"`
}

// Error 是上游返回的错误（HTTP 非 2xx 的 RFC 7807 体，或 2xx 里的 JMAP method error）。
// 只带白名单字段：title / detail / type / status，绝不带上原始响应体（创建应用专用口令时
// 响应体里就含明文口令）。
//
// 但要认清 Detail 的性质：它是**上游控制的原文**，不是本包构造的文本。实测这一版会把提交进去的
// 字段原样回显（bootstrap 甚至回显永久管理员口令），所以 Detail 完全可能含本轮的明文凭据。
// 本包只能保证「不含响应体、不含 Authorization 头」，无法凭空知道哪段子串是凭据——
// 打码必须在**知道凭据**的那一层做，即 internal/modules/mailaccount/gateway.go 的
// s.upstreamErr / safeText（唯一出口）。任何新增调用点都别把 Detail 直接拼进响应或台账。
//
// 已知残余面（本次改动没碰，因为它改的是本包既有行为，需框架侧决定）：Call 失败时
// 这行日志把 clip(ae.Detail) 写进了应用日志（zap）。应用日志不在「API 响应体 / 错误串 /
// mail_sync_log」这条不变式的管辖范围内，但它是同一个原文，因此仍是凭据的一个落点。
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

// Call 组装 JMAP 信封并 POST {base}/jmap/。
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

	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, c.baseURL+APIPath, bytes.NewReader(payload))
	if err != nil {
		return nil, 0, fmt.Errorf("stalwart: 构造请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", c.authHeader())

	resp, err := c.hc.Do(req)
	if err != nil {
		// err 里只含 URL 与传输层信息，不含请求头。
		c.log.Warn("stalwart: 请求失败", zap.String("url", c.baseURL+APIPath), zap.Error(err))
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
	// **不要把 detail 写进日志**：detail 是上游原文，可能回显本轮提交的口令
	// （改密/建号请求里的 credentials 就是它）。本包拿不到"哪段子串是凭据"，
	// 打码只发生在业务层的唯一出口（gateway.upstreamErr / safeText）。
	// 日志里只留状态码、方法名与问题标题——这三样足够定位，且不含请求内容。
	c.log.Warn("stalwart: 调用失败",
		zap.Int("status", resp.StatusCode),
		zap.String("object", ae.Method),
		zap.String("title", ae.Title))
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
