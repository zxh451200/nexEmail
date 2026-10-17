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
		if strings.EqualFold(u, managementURN) {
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

// Expand 按 JMAP 的 URI 模板规则展开占位符；值做百分号编码，防止注入额外路径或查询。
// type 里带斜杠（image/png）也必须整体编码，所以模板只能把 type/name 放在 query 上。
func Expand(tpl string, vals map[string]string) string {
	out := tpl
	for k, v := range vals {
		out = strings.ReplaceAll(out, "{"+k+"}", url.QueryEscape(v))
	}
	return out
}
