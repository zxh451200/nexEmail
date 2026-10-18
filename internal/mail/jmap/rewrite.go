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
	// ErrNoMailbox 是当前登录账号名下没有可用邮箱。这条可以照实告诉用户：
	// 说的是他自己，不涉及「某个账号是否存在」，所以不需要与其它 403 混成一句笼统话。
	ErrNoMailbox = errors.New("mail: no mailbox bound to this user")
	// ErrPushDisabled：推送订阅会让上游去访问请求里给的 URL，一期不下发也不接受这个能力。
	ErrPushDisabled = errors.New("mail: push subscriptions are disabled")
)

// managementURN 是 Stalwart 私有命名空间；出现在 using 里就说明请求想碰管理面。
const managementURN = "urn:stalwart:jmap"

// Request 是一次 JMAP 请求体的解析结果（只取代理需要判断的部分）。
type Request struct {
	Using       []string `json:"using"`
	MethodCalls [][]any  `json:"methodCalls"`

	// AccountIDs 是全部方法参数里出现的 accountId / fromAccountId（去重、保序）。
	//
	// 只扫**顶层**键（后缀匹配 accountid）：嵌套对象里的 accountId 不参与归属校验，
	// 例如 urn:ietf:params:jmap:core 的 PushSubscription/set 把 accountId 藏在 types[] 里。
	// 这不是放行越权：代理注入的是**当前用户自己那把凭据**，上游会按这把凭据判所有权，
	// 嵌套指向别人的账号只会被上游拒掉，浏览器从来没有更宽的能力。
	// 之所以还标出来，是因为这条判定依赖上游，不由本代理证明。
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
		// 一期不做推送：session 里的 eventSourceUrl / webSocketUrl 已经从下发中摘掉，
		// 浏览器正常情况下不会调这条。仍然显式拒绝，因为 PushSubscription/set 是让**上游**
		// 去访问调用方随便填的一个 URL —— 代理不该提供这个跳板。
		if strings.EqualFold(name, "PushSubscription/set") {
			return nil, ErrPushDisabled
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
// 剩下的值再统一洗一遍：文档里任何绝对 http(s) 地址都收敛成同源路径，
// 因为 capabilities 与 publicUrls 里还藏着上游自己主机名的 URL（实测），
// 而浏览器只应该跟我们说话。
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
	// 私有能力名一律不下发（见 scrubAbsoluteURLs：顶层 capabilities 与每个账号的
	// accountCapabilities 里都有，实测账号那层带 urn:stalwart:jmap）。
	// 这里先浅拷贝一层，绝不原地改缓存里的上游文档。
	for k, v := range out {
		out[k] = scrubAbsoluteURLs(v)
	}
	return out
}

// privateCapPrefix 是 Stalwart 的私有命名空间前缀，出现在任何一层都要摘掉。
const privateCapPrefix = "urn:stalwart:"

// scrubAbsoluteURLs 递归做两件事：
//   - 绝对 http(s) 地址换成同源相对路径（保留 path+query）。实测 capabilities 与 publicUrls
//     里藏着带上游主机名的 URL，而浏览器只应该跟我们说话；
//   - 丢掉任何一层里以 urn:stalwart: 开头的键（实测账号级 accountCapabilities 也带它）。
//
// 解析不出路径的地址一律丢成空串：宁可让调用点显式失败，也不把上游主机名交给浏览器。
func scrubAbsoluteURLs(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, e := range t {
			if strings.HasPrefix(strings.ToLower(k), privateCapPrefix) {
				continue
			}
			out[k] = scrubAbsoluteURLs(e)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = scrubAbsoluteURLs(e)
		}
		return out
	case string:
		if !strings.HasPrefix(strings.ToLower(t), "http://") && !strings.HasPrefix(strings.ToLower(t), "https://") {
			return t
		}
		u, err := url.Parse(t)
		if err != nil || !strings.HasPrefix(u.Path, "/") {
			return ""
		}
		if u.RawQuery != "" {
			return u.Path + "?" + u.RawQuery
		}
		return u.Path
	default:
		return v
	}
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
