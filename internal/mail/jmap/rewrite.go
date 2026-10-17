package jmap

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"
)

var (
	// ErrNotConfigured：没配 Stalwart 地址（环境变量 NEXADMIN_MAIL_URL）。
	ErrNotConfigured = errors.New("mail: stalwart url not configured")
	// ErrUpstream：上游 session 取不到或形状不对。不把上游响应体透传出去，避免泄漏。
	ErrUpstream    = errors.New("mail: jmap upstream unavailable")
	ErrBadRequest  = errors.New("mail: bad jmap request")
	ErrNoAccount   = errors.New("mail: request carries no account")
	ErrNotOwned    = errors.New("mail: account does not belong to this user")
	ErrAdminMethod = errors.New("mail: management methods are not reachable from the proxy")
)

// managementURN 是 Stalwart 私有命名空间；出现在 using 里就说明请求想碰管理面。
const managementURN = "urn:stalwart:jmap"

// Request 是一次 JMAP 请求体的解析结果（只取代理需要判断的部分）。
type Request struct {
	Using       []string `json:"using"`
	MethodCalls [][]any  `json:"methodCalls"`

	// AccountIDs 是全部方法参数里出现的 accountId / fromAccountId（去重、保序）。
	AccountIDs []string
	// Methods 是方法名，仅用于访问日志。
	Methods []string
}

// ParseRequest 解析并校验请求体：请求体必须是合法 JMAP JSON，且不得包含
// 管理面对象（x: 前缀方法或 urn:stalwart:jmap 能力）。
func ParseRequest(body []byte) (*Request, error) {
	var r Request
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, ErrBadRequest
	}
	for _, u := range r.Using {
		// 整个私有命名空间都拒，不只那一条精确 URN：将来多一个 x: 子能力也不会漏。
		if strings.HasPrefix(strings.ToLower(u), "urn:stalwart:") {
			return nil, ErrAdminMethod
		}
	}
	seen := map[string]bool{}
	for _, call := range r.MethodCalls {
		if len(call) < 2 {
			return nil, ErrBadRequest
		}
		name, ok := call[0].(string)
		if !ok {
			return nil, ErrBadRequest
		}
		// 大小写不敏感：JMAP 方法名区分大小写，但上游不会因此放宽权限，
		// 我们也不能因为 `X:Account/set` 这种写法就放行管理面对象。
		if strings.HasPrefix(strings.ToLower(name), "x:") {
			return nil, ErrAdminMethod
		}
		r.Methods = append(r.Methods, name)

		args, ok := call[1].(map[string]any)
		if !ok {
			return nil, ErrBadRequest
		}
		for k, v := range args {
			if !strings.HasSuffix(strings.ToLower(k), "accountid") {
				continue
			}
			id, ok := v.(string)
			if !ok || id == "" {
				continue
			}
			if !seen[id] {
				seen[id] = true
				r.AccountIDs = append(r.AccountIDs, id)
			}
		}
	}
	if len(r.MethodCalls) == 0 || len(r.AccountIDs) == 0 {
		return nil, ErrNoAccount
	}
	return &r, nil
}

// RewriteForBrowser 把上游 session 文档改成指向代理的文档：
// 三个端点换成本系统相对路径，并把会绕过代理的入口整个摘掉
// （推送/WebSocket/上游 OAuth 端点都不下发给浏览器）。
func RewriteForBrowser(doc map[string]any) map[string]any {
	out := make(map[string]any, len(doc))
	for k, v := range doc {
		out[k] = v
	}
	out["apiUrl"] = ProxyAPIPath
	out["uploadUrl"] = ProxyUploadPath
	out["downloadUrl"] = ProxyDownloadURL
	for _, drop := range []string{"eventSourceUrl", "webSocketUrl", "authenticationUrl", "refreshUrl"} {
		delete(out, drop)
	}
	return out
}

// Expand 按 JMAP 的 URI 模板规则展开占位符。
// '?' 之前的段用 PathEscape（斜杠必须锁在段内），之后的用 QueryEscape（值在 query 里）。
// 一律 QueryEscape 会把路径段里的斜杠也变成 %2F，而 Go 侧 c.Param 不会替你解回 query 编码。
func Expand(tpl string, vals map[string]string) string {
	head, tail := tpl, ""
	if i := strings.IndexByte(tpl, '?'); i >= 0 {
		head, tail = tpl[:i], tpl[i:]
	}
	escape := func(s string) string { return url.PathEscape(s) }
	return applyTemplate(head, vals, escape) + applyTemplate(tail, vals, url.QueryEscape)
}

func applyTemplate(part string, vals map[string]string, esc func(string) string) string {
	out := part
	for k, v := range vals {
		out = strings.ReplaceAll(out, "{"+k+"}", esc(v))
	}
	return out
}
