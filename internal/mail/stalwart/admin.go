package stalwart

// 本文件是 Stalwart 0.16.x 私有管理 schema（x:Domain / x:Account / x:AppPassword）的字段构造与
// 解析处。下列请求体字段名来自 JMAP 通用约定与 Stalwart 文档，**尚未在真实实例上实测**：
// 每个方法都写成「先查再建 + 宽容解析」，字段缺失时返回明确 error 而不是 panic，schema 一旦确认
// 只需改这里的常量与字段名。见文件末尾的 needsSpikeCheck 清单。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"go.uber.org/zap"
)

// 管理面对象名（拼成 x:<Object>/set、x:<Object>/get）。
const (
	objDomain      = "Domain"
	objAccount     = "Account"
	objAppPassword = "AppPassword"
)

// 创建应用专用口令时，明文可能出现在这些字段之一（schema 未实测，逐个试探）。
var secretKeys = []string{"password", "secret", "value", "appPassword", "token", "plainText", "credential"}

// set 调 x:<object>/set 并返回第一个 method response 的值。
func (c *Client) set(ctx context.Context, object string, args map[string]any) (map[string]any, error) {
	method := "x:" + object + "/set"
	calls := []any{[]any{method, args, "c"}}
	body, status, err := c.Call(ctx, calls)
	if err != nil {
		var ae *Error
		if asError(err, &ae) {
			ae.Method = method
			return nil, ae
		}
		return nil, err
	}
	val, err := firstResponse(body, method)
	c.log.Info("stalwart: set",
		zap.String("object", object),
		zap.Int("status", status),
		zap.Bool("ok", err == nil))
	return val, err
}

// get 调 x:<object>/get 并返回第一个 method response 的值。
func (c *Client) get(ctx context.Context, object string, args map[string]any) (map[string]any, error) {
	method := "x:" + object + "/get"
	calls := []any{[]any{method, args, "c"}}
	body, _, err := c.Call(ctx, calls)
	if err != nil {
		return nil, err
	}
	return firstResponse(body, method)
}

// firstResponse 宽容解析 {"methodResponses":[[name, value, callId]]}：
// 结构缺失 / 类型不符都返回 error；name 是 *:error 时把错误体转成 *Error（不含原始响应体）。
func firstResponse(raw []byte, method string) (map[string]any, error) {
	var env struct {
		MethodResponses []json.RawMessage `json:"methodResponses"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("stalwart: %s 响应不是合法 JSON: %w", method, err)
	}
	if len(env.MethodResponses) == 0 {
		return nil, &Error{Status: http.StatusBadGateway, Method: method, Title: "empty methodResponses"}
	}
	var parts []json.RawMessage
	if err := json.Unmarshal(env.MethodResponses[0], &parts); err != nil || len(parts) < 2 {
		return nil, fmt.Errorf("stalwart: %s 响应条目格式无法识别", method)
	}
	var name string
	_ = json.Unmarshal(parts[0], &name)

	var value map[string]any
	if err := json.Unmarshal(parts[1], &value); err != nil {
		return nil, fmt.Errorf("stalwart: %s 响应值不是对象（得到 %q）", method, name)
	}
	if strings.HasSuffix(name, ":error") {
		return nil, &Error{
			Status: http.StatusBadGateway,
			Method: orName(name, method),
			Type:   strOf(value, "type"),
			Detail: strOf(value, "detail"),
			Title:  strOf(value, "type"),
		}
	}
	if value == nil {
		value = map[string]any{}
	}
	return value, nil
}

// entry 是从 get/set 响应里挖出来的一个对象。
type entry struct {
	ID  string
	Obj map[string]any
}

// collect 把响应值里的对象挖出来。兼容三种常见形状：
//
//	{"list":[{...}]} / {"<Object>":[{...}]} / {"<Object>":{"<id>":{...}}} / {"created":{"<id>":{...}}}
func collect(value map[string]any) []entry {
	return collectDepth(value, 2)
}

func collectDepth(value map[string]any, depth int) []entry {
	var out []entry
	for k, v := range value {
		switch t := v.(type) {
		case []any:
			for _, item := range t {
				if m, ok := item.(map[string]any); ok {
					out = append(out, entry{ID: idOf(m, ""), Obj: m})
				}
			}
		case map[string]any:
			if looksObject(t) {
				out = append(out, entry{ID: idOf(t, k), Obj: t})
				continue
			}
			if depth <= 0 {
				continue
			}
			out = append(out, collectDepth(t, depth-1)...)
		}
	}
	return out
}

func looksObject(m map[string]any) bool {
	if _, ok := m["@type"]; ok {
		return true
	}
	if _, ok := m["id"]; ok {
		return true
	}
	_, hasName := m["name"]
	_, hasDomain := m["domain"]
	_, hasEmail := m["email"]
	return hasName || hasDomain || hasEmail
}

func idOf(m map[string]any, fallback string) string {
	if s := strOf(m, "id"); s != "" {
		return s
	}
	if s := strOf(m, "accountId"); s != "" {
		return s
	}
	if s := strOf(m, "principalId"); s != "" {
		return s
	}
	if s := strOf(m, "domainId"); s != "" {
		return s
	}
	// created 的键可能是真实 id，也可能是临时 id（"new" / ""），由调用方判断。
	if fallback != "" && !isTempKey(fallback) {
		return fallback
	}
	return ""
}

func isTempKey(k string) bool {
	switch strings.ToLower(strings.TrimSpace(k)) {
	case "", "new", "c", "0", "null":
		return true
	}
	return false
}

func strOf(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, ok := m[key]
	if !ok {
		return ""
	}
	switch t := v.(type) {
	case string:
		return t
	case float64:
		return strings.TrimSuffix(fmt.Sprintf("%.0f", t), ".0")
	case json.Number:
		return t.String()
	case bool:
		return ""
	default:
		return ""
	}
}

func orName(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func asError(err error, target **Error) bool {
	e, ok := err.(*Error)
	if ok && target != nil {
		*target = e
	}
	return ok
}

// EnsureDomain 确保域名在 Stalwart 里存在，返回它的 id（幂等：已存在直接复用）。
//
// 等 spike 确认：x:Domain/get 的响应形状、名称字段是 name 还是 domain。
func (c *Client) EnsureDomain(ctx context.Context, domain string) (string, error) {
	domain = normalizeDomain(domain)
	if domain == "" {
		return "", fmt.Errorf("stalwart: 域名为空")
	}
	if id, err := c.findDomain(ctx, domain); err == nil && id != "" {
		return id, nil
	} else if err != nil {
		c.log.Warn("stalwart: 域名查询失败，改为尝试创建", zap.String("domain", domain), zap.Error(err))
	}

	value, err := c.set(ctx, objDomain, map[string]any{
		"create": map[string]any{"new": map[string]any{"name": domain}},
	})
	if err != nil {
		return "", err
	}
	if id := createdID(value); id != "" {
		return id, nil
	}
	// 创建成功但没回吐 id：回查一次（多数 Stalwart 版本走这条）。
	if id, ferr := c.findDomain(ctx, domain); ferr == nil && id != "" {
		return id, nil
	}
	return "", &Error{Method: "x:" + objDomain + "/set", Title: "created id not found",
		Detail: "域名已提交创建但响应里没有 id，无法确认 schema（等 spike 确认）"}
}

// findDomain 在 x:Domain/get 的结果里按名称找 id。
func (c *Client) findDomain(ctx context.Context, domain string) (string, error) {
	value, err := c.get(ctx, objDomain, map[string]any{"ids": nil})
	if err != nil {
		return "", err
	}
	for _, e := range collect(value) {
		for _, key := range []string{"name", "domain", "id"} {
			if strings.EqualFold(strOf(e.Obj, key), domain) {
				return orName(e.ID, strOf(e.Obj, "id")), nil
			}
		}
	}
	return "", &Error{Method: "x:" + objDomain + "/get", Title: "domain not found", Detail: domain}
}

// EnsureAccount 确保邮箱账号在指定域下存在，返回 (accountID, principalID)。
// Stalwart 里账号本身就是 principal，所以 principalID 缺失时回退成 accountID。
//
// 等 spike 确认：@type 的取值、邮箱字段（email / addresses / username）、是否需要 roles。
func (c *Client) EnsureAccount(ctx context.Context, domainID, email, displayName string) (accountID, principalID string, err error) {
	email = strings.ToLower(strings.TrimSpace(email))
	if email == "" || !strings.Contains(email, "@") {
		return "", "", fmt.Errorf("stalwart: 邮箱地址不合法")
	}
	if domainID == "" {
		return "", "", fmt.Errorf("stalwart: domainID 为空")
	}
	local := email[:strings.Index(email, "@")]
	if id, pid, ferr := c.findAccount(ctx, email, local); ferr == nil && id != "" {
		return id, pid, nil
	} else if ferr != nil && !isNotFound(ferr) {
		return "", "", ferr
	}

	obj := map[string]any{
		"@type":    "User",
		"domainId": domainID,
		"email":    []string{email},
		"name":     orName(strings.TrimSpace(displayName), local),
	}
	value, err := c.set(ctx, objAccount, map[string]any{
		"create": map[string]any{"new": obj},
	})
	if err != nil {
		return "", "", err
	}
	if id := createdID(value); id != "" {
		return id, principalOf(value, id), nil
	}
	if id, pid, ferr := c.findAccount(ctx, email, local); ferr == nil && id != "" {
		return id, pid, nil
	}
	return "", "", &Error{Method: "x:" + objAccount + "/set", Title: "created id not found",
		Detail: "账号已提交创建但响应里没有 id（等 spike 确认）"}
}

func (c *Client) findAccount(ctx context.Context, email, local string) (accountID, principalID string, err error) {
	value, err := c.get(ctx, objAccount, map[string]any{"ids": nil})
	if err != nil {
		return "", "", err
	}
	for _, e := range collect(value) {
		if !accountMatches(e.Obj, email, local) {
			continue
		}
		id := orName(e.ID, strOf(e.Obj, "id"))
		if id == "" {
			continue
		}
		return id, orName(strOf(e.Obj, "principalId"), id), nil
	}
	return "", "", &Error{Method: "x:" + objAccount + "/get", Title: "account not found", Detail: email}
}

func accountMatches(obj map[string]any, email, local string) bool {
	for _, key := range []string{"email", "username", "accountName", "name"} {
		if strings.EqualFold(strOf(obj, key), email) {
			return true
		}
	}
	// 别名/多邮箱字段可能是数组或 map。
	for _, key := range []string{"email", "emails", "addresses", "aliases"} {
		if v, ok := obj[key]; ok && flattenStrings(v, email) {
			return true
		}
	}
	// 部分版本用 local part + domainId 表示账号。
	if strings.EqualFold(strOf(obj, "name"), local) || strings.EqualFold(strOf(obj, "username"), local) {
		return true
	}
	return false
}

func flattenStrings(v any, want string) bool {
	switch t := v.(type) {
	case string:
		return strings.EqualFold(t, want)
	case []any:
		for _, i := range t {
			if s, ok := i.(string); ok && strings.EqualFold(s, want) {
				return true
			}
		}
	case map[string]any:
		for _, i := range t {
			if flattenStrings(i, want) {
				return true
			}
		}
	}
	return false
}

func principalOf(value map[string]any, accountID string) string {
	if created, ok := value["created"].(map[string]any); ok {
		for _, v := range created {
			if m, ok := v.(map[string]any); ok {
				if p := strOf(m, "principalId"); p != "" {
					return p
				}
			}
		}
	}
	return accountID
}

// createdID 从 set 响应的 created 里取真实 id：优先对象内的 id 字段，其次非临时键名。
// created 的条目可能是错误对象（JMAP 允许 created 里回 *:error），命中就当作没建成。
func createdID(value map[string]any) string {
	created, ok := value["created"].(map[string]any)
	if !ok || len(created) == 0 {
		return ""
	}
	for k, v := range created {
		m, ok := v.(map[string]any)
		if !ok {
			continue
		}
		if typ := strOf(m, "type"); typ != "" && strOf(m, "description")+strOf(m, "detail") != "" {
			return "" // 创建被拒绝，交给 checkUpdated / 调用方报错
		}
		if id := strOf(m, "id"); id != "" {
			return id
		}
		if id := strOf(m, "accountId"); id != "" {
			return id
		}
		if !isTempKey(k) {
			return k
		}
	}
	return ""
}

// CreateAppPassword 给 principal 签发一个应用专用口令。
// 明文口令**只通过返回值传出一次**：不写日志、不进错误串、不落在 mail_sync_log 的 detail 里。
// expireDays <= 0 表示不过期。
//
// 等 spike 确认：x:AppPassword/set 的 create 字段名（accountId / principalId）与明文所在字段。
func (c *Client) CreateAppPassword(ctx context.Context, principalID, label string, expireDays int) (password, appPasswordID string, err error) {
	principalID = strings.TrimSpace(principalID)
	if principalID == "" {
		return "", "", fmt.Errorf("stalwart: principalID 为空")
	}
	obj := map[string]any{
		"@type":     "AppPassword",
		"accountId": principalID,
		"name":      orName(strings.TrimSpace(label), "app-password"),
	}
	if expireDays > 0 {
		obj["expires"] = time.Now().UTC().AddDate(0, 0, expireDays).Format(time.RFC3339)
	}
	value, err := c.set(ctx, objAppPassword, map[string]any{"create": map[string]any{"new": obj}})
	if err != nil {
		return "", "", err
	}
	appPasswordID = createdID(value)
	pw := findSecret(value)
	if pw == "" || looksMasked(pw) {
		return "", "", &Error{Method: "x:" + objAppPassword + "/set", Title: "secret not returned",
			Detail: fmt.Sprintf("响应里没有可用的明文口令字段（appPasswordID=%q，等 spike 确认）", appPasswordID)}
	}
	if appPasswordID == "" {
		return "", "", &Error{Method: "x:" + objAppPassword + "/set", Title: "app password id not returned"}
	}
	return pw, appPasswordID, nil
}

// findSecret 在 created 条目里试探明文字段。返回值可能被上层覆盖，这里不缓存。
func findSecret(value map[string]any) string {
	var scan func(map[string]any, int) string
	scan = func(m map[string]any, depth int) string {
		if m == nil || depth < 0 {
			return ""
		}
		for _, k := range secretKeys {
			if s := strOf(m, k); s != "" {
				return s
			}
		}
		for _, v := range m {
			switch t := v.(type) {
			case map[string]any:
				if s := scan(t, depth-1); s != "" {
					return s
				}
			case []any:
				for _, i := range t {
					if mm, ok := i.(map[string]any); ok {
						if s := scan(mm, depth-1); s != "" {
							return s
						}
					}
				}
			}
		}
		return ""
	}
	return scan(value, 3)
}

func looksMasked(s string) bool {
	return strings.Contains(s, "*") || strings.Contains(strings.ToLower(s), "redacted")
}

// RevokeAppPassword 销毁一个应用专用口令。
//
// 等 spike 确认：destroy 是数组还是 map；notDestroyed 的字段形状。
func (c *Client) RevokeAppPassword(ctx context.Context, appPasswordID string) error {
	id := strings.TrimSpace(appPasswordID)
	if id == "" {
		return fmt.Errorf("stalwart: appPasswordID 为空")
	}
	value, err := c.set(ctx, objAppPassword, map[string]any{"destroy": []string{id}})
	if err != nil {
		return err
	}
	return checkUpdated(value, id)
}

// SetQuota 设置 principal 的存储配额（MB）。quotaMB<=0 视为不限制（下发 0）。
//
// 等 spike 确认：字段名是 quota 还是 usedQuota，单位是字节还是 MB。
func (c *Client) SetQuota(ctx context.Context, principalID string, quotaMB int) error {
	id := strings.TrimSpace(principalID)
	if id == "" {
		return fmt.Errorf("stalwart: principalID 为空")
	}
	if quotaMB < 0 {
		quotaMB = 0
	}
	value, err := c.set(ctx, objAccount, map[string]any{
		"update": map[string]any{id: map[string]any{"quota": int64(quotaMB) << 20}},
	})
	if err != nil {
		return err
	}
	return checkUpdated(value, id)
}

// SetAliases 用全量列表覆盖账号别名。上游是整数组替换语义，不是增删，
// 所以调用方必须传「期望的完整列表」，传部分等于删掉其余别名。
func (c *Client) SetAliases(ctx context.Context, principalID string, aliases []string) error {
	id := strings.TrimSpace(principalID)
	if id == "" {
		return fmt.Errorf("stalwart: principalID 为空")
	}
	if aliases == nil {
		aliases = []string{}
	}
	value, err := c.set(ctx, objAccount, map[string]any{
		"update": map[string]any{id: map[string]any{"aliases": aliases}},
	})
	if err != nil {
		return err
	}
	return checkUpdated(value, id)
}

// checkUpdated 宽容检查 set 响应里的 notUpdated / notDestroyed / notCreated：
// 这些键存在且非空就说明上游拒绝了这次改动，返回错误（只带 id 与原因文本，不带响应体）。
func checkUpdated(value map[string]any, id string) error {
	for _, key := range []string{"notUpdated", "notDestroyed", "notCreated"} {
		v, ok := value[key]
		if !ok {
			continue
		}
		var (
			msg   string
			hit   bool
			codes []string
		)
		switch t := v.(type) {
		case map[string]any:
			if len(t) > 0 {
				hit = true
			}
			for k, reason := range t {
				if k == id || len(t) == 1 {
					if s, ok := reason.(string); ok {
						msg = s
					} else if m, ok := reason.(map[string]any); ok {
						msg = orName(strOf(m, "description"), strOf(m, "type"))
					}
				}
				codes = append(codes, clip(k))
			}
		case []any:
			if len(t) > 0 {
				hit = true
				msg = "被拒绝"
			}
		}
		if !hit {
			continue
		}
		if msg == "" {
			msg = strings.Join(codes, ",")
		}
		return &Error{Method: "x:set", Title: key, Detail: clip(fmt.Sprintf("id=%s: %s", id, msg))}
	}
	return nil
}

func isNotFound(err error) bool {
	var ae *Error
	if asError(err, &ae) {
		return ae.IsNotFound()
	}
	return false
}

func normalizeDomain(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.TrimPrefix(s, "@")
	if i := strings.IndexAny(s, "/:"); i >= 0 {
		s = s[:i]
	}
	return strings.TrimRight(s, ".")
}

// needsSpikeCheck（真实实例上要逐条确认，本包已按「先查再建 + 多字段试探」写，改动集中在这里）：
//  1. x:Domain 的名称字段（name / domain）与 create 后是否返回 id。
//  2. x:Account 的 @type 取值、邮箱字段（email / addresses / username）、是否必须带 roles。
//  3. principalId 是否等于 accountId（当前假设相等时回退）。
//  4. x:AppPassword 的 create 字段名与明文口令所在字段（secretKeys 列表）。
//  5. destroy 的参数形状（当前用数组）、notUpdated/notDestroyed 的形状。
//  6. quota 的字段名与单位（当前按字节下发）。
//  7. urn 列表是否需要额外的 urn:ietf:params:jmap:principal 之类。
//  8. SCIM（internal/mail/scim）：/scim/v2/Users 是否默认开启、filter 语法是否支持
//     `userName eq "x"`、PATCH [{"op":"replace","path":"active"}] 是否被接受。
//  9. SCIM 的 userName 大小写语义（我们按小写邮箱写入并以此回查）。
