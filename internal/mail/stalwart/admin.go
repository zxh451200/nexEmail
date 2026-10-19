package stalwart

// 本文件是 Stalwart 0.16.x 私有管理 schema（x:Domain / x:Account）的字段构造与解析处。
//
// 这里的字段名与语义**已在本地 Stalwart 0.16.26 社区版上实测**（2026-10-17，bootstrap 完成后
// 逐条 create/get/update 回读），实测结论记在文件末尾。升级 Stalwart 版本时按同样方式重跑一遍，
// 改动集中在这一个包，业务模块（internal/modules/*）不感知字段细节。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"go.uber.org/zap"
)

// 管理面对象名（拼成 x:<Object>/set、x:<Object>/get）。
const (
	objDomain  = "Domain"
	objAccount = "Account"
)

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
// 实测：x:Domain/get 的条目用 `name` 表示域名，create {"name":域} 会回 created.new.id。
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
		Detail: "域名已提交创建但响应里没有 id（实测 create 会回 created.new.id，走到这里说明上游版本变了）"}
}

// DomainDNSRecords 返回某个域在邮件服务里登记的可粘贴 DNS 记录（实测就是 x:Domain/get 的 dnsZoneFile，
// 里面含 DKIM 两个 selector、SPF、MX、DMARC）。域不存在时返回 IsNotFound() 为真的 *Error。
func (c *Client) DomainDNSRecords(ctx context.Context, domain string) (string, error) {
	domain = normalizeDomain(domain)
	if domain == "" {
		return "", fmt.Errorf("stalwart: 域名为空")
	}
	value, err := c.get(ctx, objDomain, map[string]any{"ids": nil})
	if err != nil {
		return "", err
	}
	for _, e := range collect(value) {
		if strings.EqualFold(strOf(e.Obj, "name"), domain) {
			return strOf(e.Obj, "dnsZoneFile"), nil
		}
	}
	return "", &Error{Method: "x:" + objDomain + "/get", Title: "domain not found", Detail: domain}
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

// EnsureAccount 确保邮箱账号在指定域下存在，返回账号 id；已存在时不动它的凭据。
//
// 实测（本地 Stalwart 0.16.26 社区版，2026-10-17）：
//   - 可写属性是 {"@type":"User","name":"<本地部分>","domainId":"<域 id>"}；
//     `email` 不是属性，`emailAddress` 由服务端拼出来、客户端改不动
//     （报 "Cannot modify server set property"），所以邮箱地址要靠 name+domainId 组出来再回读确认。
//   - `domainId` 在 create 与 update 里都是必填，缺了报 validationFailed。
//   - 普通账号的 id 就等于它在 JMAP 里的 accountId（实测 m1 → id "d"，session primaryAccounts 也是 "d"）。
//   - 每个账号只允许一把 Password 凭据（"Only one password credential is allowed."），
//     所以口令必须在创建时一起给出：明文只经过这一次参数传递，不写日志、不进错误串。
func (c *Client) EnsureAccount(ctx context.Context, domainID, email, password string) (string, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	if email == "" || !strings.Contains(email, "@") {
		return "", fmt.Errorf("stalwart: 邮箱地址不合法")
	}
	if domainID == "" {
		return "", fmt.Errorf("stalwart: domainID 为空")
	}
	local := email[:strings.Index(email, "@")]
	if id, ferr := c.findAccount(ctx, email, local, domainID); ferr == nil && id != "" {
		return id, nil // 幂等：已存在的邮箱不换口令
	} else if ferr != nil && !isNotFound(ferr) {
		return "", ferr
	}
	if strings.TrimSpace(password) == "" {
		return "", fmt.Errorf("stalwart: 创建邮箱必须同时给出初始口令")
	}

	obj := map[string]any{
		"@type":       "User",
		"name":        local,
		"domainId":    domainID,
		"credentials": map[string]any{"0": map[string]any{"@type": "Password", "secret": password}},
	}
	value, err := c.set(ctx, objAccount, map[string]any{"create": map[string]any{"new": obj}})
	if err != nil {
		return "", err
	}
	id := createdID(value)
	if id == "" {
		found, ferr := c.findAccount(ctx, email, local, domainID)
		if ferr != nil || found == "" {
			return "", &Error{Method: "x:" + objAccount + "/set", Title: "created id not found",
				Detail: "账号已提交创建但响应里没有 id"}
		}
		id = found
	}
	return id, nil
}

// SetCredential 替换账号的唯一凭据口令。credentials 是整 map 替换（实测：写入两条时第二条能落库
// 但登不进去，且创建阶段直接拒绝两条），所以这里永远只提交一条。
func (c *Client) SetCredential(ctx context.Context, domainID, accountID, password string) error {
	if strings.TrimSpace(password) == "" {
		return fmt.Errorf("stalwart: 口令为空")
	}
	return c.patch(ctx, domainID, accountID, map[string]any{
		"credentials": map[string]any{"0": map[string]any{"@type": "Password", "secret": password}},
	})
}

// DisableLogin 清空凭据：登录立刻失效，但邮箱和其中的邮件都保留。
// 实测 credentials={} 之后 Basic 认证 401，账号对象与别名仍在——这就是「停用不删号」的落点。
func (c *Client) DisableLogin(ctx context.Context, domainID, accountID string) error {
	return c.patch(ctx, domainID, accountID, map[string]any{"credentials": map[string]any{}})
}

// patch 给一个账号补上必填的 domainId 后提交局部更新。
func (c *Client) patch(ctx context.Context, domainID, accountID string, props map[string]any) error {
	accountID = strings.TrimSpace(accountID)
	if accountID == "" {
		return fmt.Errorf("stalwart: accountID 为空")
	}
	if domainID == "" {
		return fmt.Errorf("stalwart: domainID 为空（更新账号时必填）")
	}
	if props == nil {
		props = map[string]any{}
	}
	props["domainId"] = domainID
	value, err := c.set(ctx, objAccount, map[string]any{"update": map[string]any{accountID: props}})
	if err != nil {
		return err
	}
	return checkUpdated(value, accountID)
}

// findAccount 在 x:Account/get 的结果里按邮箱地址找账号 id。domainID 用来钉死回退分支：
// 一实例多域时，两个域都可能有 ops 这个本地部分，只比 name 会把 A 域的账号当成 B 域的复用掉，
// 于是第二个邮箱永远建不出来（静默错误，比报错更糟）。
func (c *Client) findAccount(ctx context.Context, email, local, domainID string) (string, error) {
	value, err := c.get(ctx, objAccount, map[string]any{"ids": nil})
	if err != nil {
		return "", err
	}
	for _, e := range collect(value) {
		if !accountMatches(e.Obj, email, local, domainID) {
			continue
		}
		if id := orName(e.ID, strOf(e.Obj, "id")); id != "" {
			return id, nil
		}
	}
	return "", &Error{Method: "x:" + objAccount + "/get", Title: "account not found", Detail: email}
}

// accountMatches 先认服务端的 emailAddress（权威），再退到 name==本地部分 且 domainId 相符。
func accountMatches(obj map[string]any, email, local, domainID string) bool {
	if strings.EqualFold(strOf(obj, "emailAddress"), email) {
		return true
	}
	if !strings.EqualFold(strOf(obj, "name"), local) {
		return false
	}
	got := strOf(obj, "domainId")
	return got != "" && domainID != "" && got == domainID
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

// ErrSingleCredential 是社区版 Stalwart 0.16.26 的硬限制：一个账号只允许一把 Password 凭据
// （创建两条时报 "Only one password credential is allowed."），而 x:AppPassword 与 x:ApiKey 的
// create 在实测的四种字段组合下全部返回 notFound。
// 所以「按设备签发、可单独吊销的应用专用口令」在这版上游做不到：调用方要显式拒绝这个功能，
// 而不是发一次注定失败的请求。
var ErrSingleCredential = errors.New("stalwart: 社区版每个邮箱只支持一把口令，无法签发应用专用口令")

// ErrNoQuotaField 同样是实测结论：x:Account 没有可写的配额属性
// （`quota` 报 Invalid property，`quotas` 的 map 键一律 Invalid key），也没有 x:Quota 对象
// （unknownMethod）。域级也试过：quota/quotas/diskQuota 一律 Invalid property，
// 所以这一版**无处可设**，容量只能在 Stalwart 之外做（磁盘配额）。
var ErrNoQuotaField = errors.New("stalwart: 该版本的管理面不支持设置账号存储配额")

// CreateAppPassword / SetQuota 保留签名但立刻失败：让业务层拿到明确原因，
// 而不是等一个必然被上游拒绝的请求超时。
func (c *Client) CreateAppPassword(context.Context, string, string, int) (string, string, error) {
	return "", "", ErrSingleCredential
}

func (c *Client) RevokeAppPassword(context.Context, string) error { return ErrSingleCredential }

func (c *Client) SetQuota(context.Context, string, int) error { return ErrNoQuotaField }

// SetAliases 用本地部分的全量列表覆盖账号别名。
//
// 实测（0.16.26）两点决定了这里的形状：
//   - 条目是 map（键 "0","1"…），每条必须带 {"name":"<本地部分>","domainId":"<域 id>"}；
//     只给 name 报 "Required, property domainId"，给完整邮箱地址报 "Invalid email local part"。
//   - 整表替换：先推 [A,B] 再推 [C]，回读只剩 C。所以调用方必须传期望的完整列表，
//     传部分等于删掉其余别名（业务层的加锁与补偿就是为这条语义准备的）。
func (c *Client) SetAliases(ctx context.Context, domainID, accountID string, locals []string) error {
	entries := map[string]any{}
	for _, l := range locals {
		l = strings.ToLower(strings.TrimSpace(l))
		if l == "" {
			continue
		}
		entries[strconv.Itoa(len(entries))] = map[string]any{"name": l, "domainId": domainID}
	}
	return c.patch(ctx, domainID, accountID, map[string]any{"aliases": entries})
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
	// 「方法 ok」不等于「对象改了」：上游可能整批静默忽略（本项目在数据面实测到过同款形态）。
	// 唯一能算成功的证据是 updated 里有这个 id（值是 null 也算，判键不判真值）。
	upd, ok := value["updated"].(map[string]any)
	if !ok {
		return &Error{Method: "x:set", Title: "missing-updated-entry", Detail: clip("id=" + id)}
	}
	if _, present := upd[id]; !present {
		return &Error{Method: "x:set", Title: "missing-updated-entry", Detail: clip("id=" + id)}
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

// 实测记录（本地 Stalwart 0.16.26 社区版，2026-10-17，Windows 单机 + RocksDB，bootstrap 完成后逐条验证）：
//
//	管理面入口   POST {base}/jmap/；{base}/api 一律 404。
//	管理面鉴权   Basic（管理员邮箱+口令）实测可用；API key 无法自助创建（x:ApiKey 对象存在但
//	            create 返回 notFound），所以 Bearer 这条路留作可选、不作为默认。
//	Domain      create {"name":域} → created.new.id；get 的条目用 name 匹配。
//	Account     create {"@type":"User","name":本地部分,"domainId":域 id,
//	            "credentials":{"0":{"@type":"Password","secret":口令}}}；
//	            email 不是属性，emailAddress 服务端派生且不可写；domainId 在 create/update 都必填。
//	账号 id       普通账号的 id == 它的 JMAP accountId（实测 m1 → "d"，session primaryAccounts 也是 "d"）。
//	凭据          每账号只允许一把 Password；credentials 整 map 替换；置空后 Basic 立刻 401（邮箱保留）。
//	别名          条目 {"0":{"name":本地部分,"domainId":域 id}}；整表替换（推 [A,B] 再推 [C] 只剩 C）；
//	            上游会把 name 规范化成小写并补 enabled:true。
//	配额          无解：quota 报 Invalid property，quotas 的 map 键一律 Invalid key，x:Quota unknownMethod；
//	            域级也不行（quota/quotas/diskQuota 一律 Invalid property），容量只能靠外部磁盘配额。
//	口令过期       credentials.0.expiresAt 写得进也回读得到，但**不强制**：设成两天前仍能 Basic 登录。
//	DNS 记录       x:Domain/get 带 dnsZoneFile，是可粘贴的权威记录（DKIM 两个 selector、SPF、MX、DMARC）——
//	            体检页要填的 dkim_selector 就从这里来。
//	应用专用口令   做不到：x:AppPassword create 四种字段组合全部 notFound。
//	SCIM         企业版专属：/scim/v2/Users 返回 403 "only available in the Enterprise edition"，
//	            域对象上也有 allowScimProvisioning:false。目录同步因此走本包的管理面对象。
//	数据面鉴权     Bearer <邮箱口令> 返回 401，只有 Basic 可用 —— webmail 代理必须用 Basic（见 internal/mail/jmap）。
//	session 模板  apiUrl /jmap/，uploadUrl /jmap/upload/{accountId}/，
//	            downloadUrl /jmap/download/{accountId}/{blobId}/{name}?accept={type}。
