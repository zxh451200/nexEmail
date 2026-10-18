package mailaccount

// 这个文件里的假实现就是新契约的形状（Stalwart 0.16.26 社区版实测得出）：
//   - 开通 = EnsureDomain + EnsureAccount(域 id, 邮箱, 初始口令)：口令随创建一次性提交，
//     因为实测「每个账号只允许一把 Password」，上游不接受先建号再补口令；
//   - 没有签发/吊销应用专用口令，也没有配额下发：这两件事在这版上游做不到，
//     所以台账里的 quota_mb 只是本地记账，mail_app_password 行只在「重置口令」时追加；
//   - 账号 id 就是它的 JMAP accountId（不再有独立 principalId）。
// 安全不变式（逐条都有对应断言，改动前先看注释）：
//   1. 明文口令只允许出现在「发给上游的那一个凭据参数」和「本次响应」里，
//      绝不落库、绝不进错误串、绝不进 mail_sync_log.detail；
//   2. 落库的 cred_cipher 必须是 enc:v1: 前缀的密文，且解得回刚发去的那把口令。

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"

	"nexemail/core/secret"
	"nexemail/internal/mail/settings"
	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

// fakeGW 是 Stalwart 管理面的假实现：记录每次调用的入参，返回可控结果。
// 编译期钉子：Gateway 接口一旦漂了（多/少方法、参数换了顺序），这里立刻编译不过。
var _ Gateway = (*fakeGW)(nil)

type credTarget struct {
	domainID  string
	accountID string
	password  string
}

// String 把口令掩掉：这个结构体常出现在 t.Fatalf 的输出里（`%+v`）。
// 打印的是测试 fixture 不算真泄漏，但「凭据字段可以随手打印」这个习惯
// 会一路带进生产代码，而生产代码里同样的 %v 打的是用户真实口令。
func (c credTarget) String() string {
	return fmt.Sprintf("{domainID:%s accountID:%s password:***(len=%d)}", c.domainID, c.accountID, len(c.password))
}

// 这条不是形式：把 String() 删掉它就该红——因为下面这些 Fatalf 都在用 %+v 打印凭据调用。
func TestCredTargetNeverPrintsPassword(t *testing.T) {
	const pw = "zzFixturePassw0rd-123456"
	for _, form := range []string{"%v", "%+v", "%s", "#%v"} {
		out := fmt.Sprintf(form, credTarget{domainID: "dom-1", accountID: "acct-1", password: pw})
		if strings.Contains(out, pw) {
			t.Errorf("形式 %s 把口令打出来了: %s", form, out)
		}
	}
	// 切片形态（测试失败信息里最常见）
	if out := fmt.Sprintf("%+v", []credTarget{{accountID: "a", password: pw}}); strings.Contains(out, pw) {
		t.Errorf("切片形态泄漏: %s", out)
	}
}

type fakeGW struct {
	domainID  string
	accountID string

	// 观测到的入参。
	gotDomain   string
	gotDomainID string // EnsureAccount 收到的域 id（实测 create/update 都必填）
	gotEmail    string
	gotInitPass string // EnsureAccount 收到的初始口令——明文唯一合法的去处

	credCalls    []credTarget // SetCredential：重置邮箱口令 / 目录启用
	disableCalls []credTarget // DisableLogin：清空凭据 = 停用不删号
	aliasDoms    []string     // SetAliases 收到的 domainId（每条别名都要带）
	aliasAccts   []string     // SetAliases 收到的 accountId
	aliasLists   [][]string   // 每次推送的全量本地部分列表（上游是整表替换语义）

	failOn string // "domain" / "account" / "credential" / "disable" / "alias" 时返回错误
	err    error
}

func (f *fakeGW) EnsureDomain(_ context.Context, domain string) (string, error) {
	f.gotDomain = domain
	if f.failOn == "domain" {
		return "", f.err
	}
	return f.domainID, nil
}

func (f *fakeGW) EnsureAccount(_ context.Context, domainID, email, password string) (string, error) {
	f.gotDomainID, f.gotEmail, f.gotInitPass = domainID, email, password
	if f.failOn == "account" {
		return "", f.err
	}
	return f.accountID, nil
}

func (f *fakeGW) SetCredential(_ context.Context, domainID, accountID, password string) error {
	f.credCalls = append(f.credCalls, credTarget{domainID, accountID, password})
	// 口令轮换与目录启用都走这里：failOn=="credential" 时 f.err 就是要返回的上游拒绝。
	return f.err
}

func (f *fakeGW) DisableLogin(_ context.Context, domainID, accountID string) error {
	f.disableCalls = append(f.disableCalls, credTarget{domainID, accountID, ""})
	return f.err
}

func (f *fakeGW) SetAliases(_ context.Context, domainID, accountID string, locals []string) error {
	f.aliasDoms = append(f.aliasDoms, domainID)
	f.aliasAccts = append(f.aliasAccts, accountID)
	f.aliasLists = append(f.aliasLists, append([]string(nil), locals...))
	return f.err
}

// plainLeaked 断言「口令没被当成普通业务参数带过去」：
// 域 id、账号 id、邮箱地址、别名列表这些参数里出现明文，就说明有人把它拼进了 URL/对象名。
func (f *fakeGW) plainLeaked() string {
	if f.gotInitPass == "" {
		return ""
	}
	parts := []string{f.gotDomain, f.gotDomainID, f.gotEmail, f.accountID}
	for _, l := range f.aliasLists {
		parts = append(parts, strings.Join(l, ","))
	}
	for _, d := range f.aliasDoms {
		parts = append(parts, d)
	}
	for _, a := range f.aliasAccts {
		parts = append(parts, a)
	}
	for _, c := range f.disableCalls {
		parts = append(parts, c.domainID, c.accountID)
	}
	for _, c := range f.credCalls {
		parts = append(parts, c.domainID, c.accountID)
	}
	if strings.Contains(strings.Join(parts, "\n"), f.gotInitPass) {
		return strings.Join(parts, "\n")
	}
	return ""
}

// freshAccountRows 是尚未开通（没有凭据列）的账号行。
func freshAccountRows(status string) *sqlmock.Rows {
	return sqlmock.NewRows([]string{"id", "tenant_id", "email", "user_id", "status", "quota_mb", "created_at", "updated_at"}).
		AddRow(int64(7001), int64(1), "li@corp.example", testUserID, status, 500, time.Now(), time.Now())
}

// unprovisionedDomainRows 是 accountRows 少一块料的版本：有 accountId 却没有 domainId。
// 实测 update 与每条别名都必须带 domainId，所以这种行不该被推任何东西（含别名）。
func unprovisionedDomainRows() *sqlmock.Rows {
	return sqlmock.NewRows([]string{
		"id", "tenant_id", "email", "user_id", "status", "quota_mb",
		"cred_cipher", "stalwart_account_id", "stalwart_principal_id", "stalwart_domain_id",
		"created_at", "updated_at",
	}).AddRow(
		int64(5001), int64(1), "zhang@corp.example", testUserID, StatusEnabled, 0,
		testCiphertext, "acct-stalwart-1", "", "",
		time.Now(), time.Now())
}

func readyConfig() *settings.Config {
	cfg := settings.Defaults()
	cfg.URL = "https://mail.test"
	cfg.SetAdminKey("test-admin-key")
	return cfg
}

func readyBasicConfig() *settings.Config {
	cfg := settings.Defaults()
	cfg.URL = "https://mail.test"
	cfg.SetAdminBasic("admin@corp.example", "basic-admin-pass")
	return cfg
}

func newProvisionSvc(t *testing.T, gw Gateway) (*Service, sqlmock.Sqlmock, context.Context) {
	t.Helper()
	s, mock, ctx := newTestSvc(t)
	s.cfg = readyConfig()
	s.gw = gw
	return s, mock, ctx
}

// argList 收集一条语句的全部参数文本（按位置顺序）。
// sqlmock 只按正则匹配 SQL、从不执行，所以想断言「落库参数里没有口令」
// 「台账里的 kind 真的是 provision」，只能靠这种逐参数抓取的 matcher；
// 参数个数由 captureAll 精确锁定，少一个/多一个都算 SQL 形状变了。
type argList struct {
	mu   sync.Mutex
	vals []string
}

func (a *argList) Match(v driver.Value) bool {
	str := fmt.Sprint(v)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.vals = append(a.vals, str)
	return true
}

func (a *argList) joined() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return strings.Join(a.vals, "\n")
}

func (a *argList) at(i int) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if i < 0 || i >= len(a.vals) {
		return ""
	}
	return a.vals[i]
}

func (a *argList) has(sub string) bool { return strings.Contains(a.joined(), sub) }

func captureAll(a *argList, n int) []driver.Value {
	out := make([]driver.Value, n)
	for i := range out {
		out[i] = a
	}
	return out
}

// cipherCapture 断言 cred_cipher 那一列写入的是 enc:v1: 密文，并把值留给上层做解密回环校验。
type cipherCapture struct {
	dest *string
}

func (c cipherCapture) Match(v driver.Value) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	if c.dest != nil {
		*c.dest = s
	}
	return strings.HasPrefix(s, secret.Prefix)
}

// positional 把 n 个位置的参数抓取器换成专门的 matcher（用来在整串 AnyArg 里点名某一位）。
func positional(a *argList, n, idx int, special sqlmock.Argument) []driver.Value {
	out := captureAll(a, n)
	out[idx] = special
	return out
}

// TestProvisionStoresOnlyCiphertext 覆盖完整开通链路：
// 上游参数正确（域 id 一路传到账号创建）、账号行按密文落库、成功日志落库，
// 并且明文一次都不落库、不出现在任何台账文本里。
func TestProvisionStoresOnlyCiphertext(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-9", accountID: "acct-9"}
	s, mock, ctx := newProvisionSvc(t, gw)

	// 生产环境里框架的租户插件（core/database/database.go 注册）会再追加 tenant_id 条件；
	// sqlmock 装的这个 DB 挂不上未导出的插件，所以断言只到 id 为止。
	var stored string
	var upd argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectBegin()
	// gorm 对 map 形式的 Updates 会按列名排序：cred_cipher, last_sync_at,
	// stalwart_account_id, stalwart_domain_id, stalwart_principal_id, updated_at, WHERE id。
	mock.ExpectExec("UPDATE `mailaccount`").WithArgs(
		cipherCapture{dest: &stored},
		sqlmock.AnyArg(), // last_sync_at
		"acct-9",         // stalwart_account_id
		"dom-9",          // stalwart_domain_id
		"acct-9",         // stalwart_principal_id：实测与 accountId 同一个值
		sqlmock.AnyArg(), // updated_at（gorm 自动补）
		int64(7001),      // WHERE id
	).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectCommit()
	mock.ExpectExec("INSERT INTO `mail_sync_log`").
		WithArgs(captureAll(&upd, 9)...).
		WillReturnResult(sqlmock.NewResult(1, 1))

	if err := s.Provision(ctx, idgen.ID(7001)); err != nil {
		t.Fatalf("开通应当成功: %v", err)
	}
	if gw.gotDomain != "corp.example" || gw.gotEmail != "li@corp.example" {
		t.Fatalf("上游调用参数不对: domain=%q email=%q", gw.gotDomain, gw.gotEmail)
	}
	if gw.gotDomainID != "dom-9" {
		t.Fatalf("创建账号必须把 EnsureDomain 拿到的 domainId 传下去（实测 create 必填），实际 %q", gw.gotDomainID)
	}
	if gw.gotInitPass == "" || len(gw.gotInitPass) < 16 {
		t.Fatalf("初始口令必须由本模块生成且够长，实际长度 %d", len(gw.gotInitPass))
	}
	if stored == "" {
		t.Fatal("没有捕获到 cred_cipher 的写入，说明这条 UPDATE 未按预期发生")
	}
	if strings.Contains(stored, gw.gotInitPass) {
		t.Fatal("明文凭据被写进了数据库")
	}
	got, err := secret.Decrypt(stored)
	if err != nil || got != gw.gotInitPass {
		t.Fatalf("库里存的密文应当能解回刚发给上游的那把口令（err=%v）", err)
	}
	// 配额：实测这一版管理面没有可写配额属性，所以 quota_mb 只是本地台账，
	// Gateway 里根本没有下发配额的方法（编译期就锁死了）。
	// 凭据写回则**必须发生且只发生一次**：EnsureAccount 命中已存在的账号时不换口令，
	// 少了这一步，「上游建号成功、本地落库失败」的重试会让密文列与上游凭据永久分叉（webmail 恒 401）。
	if len(gw.credCalls) != 1 {
		t.Fatalf("开通必须把生成的口令写回上游凭据，实际调用 %d 次", len(gw.credCalls))
	}
	c := gw.credCalls[0]
	if c.password != gw.gotInitPass || c.domainID != gw.gotDomainID || c.accountID != gw.accountID {
		t.Fatalf("写回的凭据不对：domain=%q account=%q 口令是否为本次生成的=%v",
			c.domainID, c.accountID, c.password == gw.gotInitPass)
	}
	// 开通流程绝不该走「清空凭据」那条路（那是停用）。
	if len(gw.disableCalls) != 0 {
		t.Fatalf("开通不该清空凭据: disable=%d", len(gw.disableCalls))
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足（开通不该再写 mail_app_password）: %v", e)
	}
	if leak := gw.plainLeaked(); leak != "" {
		t.Fatal("把口令当普通参数发给了上游")
	}
	// 成功台账：kind=provision，且 detail 里没有任何口令痕迹。
	if !strings.Contains(upd.joined(), SyncKindProvision) {
		t.Fatalf("同步日志 kind 应为 %q，实际参数: %s", SyncKindProvision, upd.joined())
	}
	if strings.Contains(upd.joined(), gw.gotInitPass) {
		t.Fatal("mail_sync_log 里出现了明文口令")
	}
}

// TestProvisionFailureWritesFailedLedger：上游失败要留 failed 台账交给补偿 worker 重试，
// 台账文本与错误串都不许带出刚生成的那把口令，也不许留下半个凭据列。
func TestProvisionFailureWritesFailedLedger(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{
		domainID: "d", accountID: "a",
		failOn: "account", err: &fakeUpstreamErr{msg: "stalwart: x:Account/set: 域不存在 [http 404]"},
	}
	s, mock, ctx := newProvisionSvc(t, gw)

	var log argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectExec("INSERT INTO `mail_sync_log`").
		WithArgs(captureAll(&log, 9)...).
		WillReturnResult(sqlmock.NewResult(1, 1))

	err := s.Provision(ctx, idgen.ID(7001))
	if err == nil {
		t.Fatal("上游失败时开通必须返回错误")
	}
	assertNoSecret(t, "返回错误", err.Error())
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("失败也要写 failed 台账: %v", e)
	}
	if gw.gotInitPass == "" {
		t.Fatal("用例没走到凭据创建这一步")
	}
	if strings.Contains(log.joined(), gw.gotInitPass) || strings.Contains(err.Error(), gw.gotInitPass) {
		t.Fatalf("失败台账/错误串泄漏了刚生成的口令: %s", log.joined())
	}
	if !strings.Contains(log.at(7), "域不存在") {
		t.Fatalf("detail 应当保留上游原因（第 9 个参数起是 attempts），实际 %q / 全部 %q", log.at(7), log.joined())
	}
	// 失败时一行账号数据都不许改（否则会把「没开通成功」写成半成品状态）。
	if len(gw.credCalls) != 0 || len(gw.disableCalls) != 0 {
		t.Fatal("上游失败后不该继续动凭据")
	}
}

// TestProvisionNotConfigured：配置不齐时明确失败（503），不 panic、不碰上游。
// 提示必须同时点出 URL 和两组凭据环境变量 —— 社区版只有 Basic 可用，
// 只提示 ADMIN_KEY 会让人一直配一个用不上的东西。
func TestProvisionNotConfigured(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "d", accountID: "a"}
	s, mock, ctx := newTestSvc(t)
	s.cfg = settings.Defaults()
	s.gw = gw
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectExec("INSERT INTO `mail_sync_log`").WillReturnResult(sqlmock.NewResult(1, 1))

	err := s.Provision(ctx, idgen.ID(7001))
	if err == nil {
		t.Fatal("未配置时必须失败")
	}
	if k := errKey(t, err); k != "error.mail_not_configured" {
		t.Fatalf("缺部署级配置必须回 error.mail_not_configured，实际 %q", k)
	}
	msg := renderedMsg(t, err)
	if !strings.Contains(msg, "邮件服务未配置") {
		t.Fatalf("这句话要指明邮件服务未配置，实际 %q", msg)
	}
	// 部署级缺配置时，这句话必须点名该配哪些环境变量：运维照着它就能修好，
	// 不用去翻代码。核对的是**渲染后的文案**（字典里那条），不是 key。
	for _, env := range []string{settings.EnvURL, settings.EnvAdminKey, settings.EnvAdminUser, settings.EnvAdminPassword} {
		if !strings.Contains(msg, env) {
			t.Errorf("配置提示里应当点名 %s（社区版靠 user/password 这一组）", env)
		}
	}
	if gw.gotDomain != "" || len(gw.credCalls) != 0 {
		t.Fatal("未配置时不该向下游发任何请求")
	}
	// Basic 齐备即算配置完成（社区版路径）。
	b := newProvisionSvcWith(t, gw, readyBasicConfig())
	if _, err := b.gateway(); err != nil {
		t.Fatalf("配了 Basic 就应当可用: %v", err)
	}
}

func newProvisionSvcWith(t *testing.T, gw Gateway, cfg *settings.Config) *Service {
	t.Helper()
	s, _, _ := newTestSvc(t)
	s.cfg = cfg
	s.gw = gw
	return s
}

// TestProvisionTwiceIsRejected：已开通账号再次开通返回冲突，绝不静默轮换凭据。
func TestProvisionTwiceIsRejected(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "d", accountID: "a"}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	// 409 不是「调用方错误」，所以这条冲突也会落一条 failed 台账（运维要看得见重复点击）。
	var log argList
	mock.ExpectExec("INSERT INTO `mail_sync_log`").
		WithArgs(captureAll(&log, 9)...).
		WillReturnResult(sqlmock.NewResult(1, 1))
	err := s.Provision(ctx, idgen.ID(5001))
	if err == nil {
		t.Fatal("已开通账号必须再开通失败")
	}
	if k := errKey(t, err); k != "error.already_provisioned" {
		t.Fatalf("已开通账号必须回 error.already_provisioned，实际 %q", k)
	}
	if msg := renderedMsg(t, err); !strings.Contains(msg, "已开通") {
		t.Fatalf("文案要说明已经开通过，实际 %q", msg)
	}
	assertNoSecret(t, "错误串", err.Error())
	if strings.Contains(log.joined(), testPlain) || strings.Contains(log.joined(), testCiphertext) {
		t.Fatalf("冲突台账里不许出现凭据: %s", log.joined())
	}
	if gw.gotDomain != "" || len(gw.credCalls) != 0 {
		t.Fatal("冲突时不该碰上游")
	}
}

// TestRetryFromLogSkipsProvisioned：补偿遇到「其实已开通」的账号直接结案，不轮换凭据。
func TestRetryFromLogSkipsProvisioned(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "d", accountID: "a"}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	if err := s.RetryFromLog(ctx, syncworker.Task{ID: 1, TenantID: 1, Kind: SyncKindProvision, Target: "5001"}); err != nil {
		t.Fatalf("已开通账号的补偿应当直接成功: %v", err)
	}
	if len(gw.credCalls) != 0 || gw.gotEmail != "" {
		t.Fatal("已开通账号的补偿不该重放创建/凭据")
	}
}

// TestIssuePasswordRotatesTheSingleCredential：
// 实测每账号只有一把 Password，所以「签发口令」的真实语义是**重置邮箱口令**：
//
//	SetCredential(域 id, 账号 id, 新口令) → cred_cipher 换成新密文 → 追加一条台账（AppPasswordID 为空，
//	因为上游 update 的响应不回吐凭据 id）→ 明文只在这次响应里出现一次。
func TestIssuePasswordRotatesTheSingleCredential(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-1", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)

	var stored, ledger string
	var pwInsert, log, updAcct argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	mock.ExpectBegin()
	// 上游只有一把凭据，所以台账必须维持「最多一条未失效」：先把旧行标 revoked=true，再插新行。
	mock.ExpectExec("UPDATE `mail_app_password`").
		WithArgs(true, sqlmock.AnyArg(), int64(5001), false).
		WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectExec("INSERT INTO `mail_app_password`").
		WithArgs(positional(&pwInsert, 10, 6, cipherCapture{dest: &ledger})...).
		WillReturnResult(sqlmock.NewResult(1, 1))
	mock.ExpectExec("UPDATE `mailaccount`").
		WithArgs(positional(&updAcct, 3, 0, cipherCapture{dest: &stored})...).
		WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectCommit()
	mock.ExpectExec("INSERT INTO `mail_sync_log`").
		WithArgs(captureAll(&log, 9)...).
		WillReturnResult(sqlmock.NewResult(1, 1))

	issued, err := s.IssuePassword(ctx, idgen.ID(5001), PasswordForm{Label: "手机"})
	if err != nil {
		t.Fatalf("重置口令应当成功: %v", err)
	}
	if len(gw.credCalls) != 1 {
		t.Fatalf("SetCredential 调用 %d 次，期望恰好 1 次", len(gw.credCalls))
	}
	call := gw.credCalls[0]
	if call.domainID != "dom-1" || call.accountID != stAccount {
		t.Fatalf("重置口令必须带 domainId + accountId（实测两者都必填）: %+v", call)
	}
	if call.password == "" || call.password == testPlain {
		t.Fatal("必须是新生成的口令，不能沿用台账里的旧明文/空串")
	}
	if issued == nil || issued.Password != call.password {
		t.Fatal("响应里的一次性明文必须就是刚写进上游的那把口令")
	}
	// 实测：上游不回吐凭据对象 id，所以台账这一列必须留空（有值会让人以为能单独吊销它）。
	if issued.AppPasswordID != "" {
		t.Fatalf("AppPasswordID 应当为空（社区版做不到单独吊销），实际 %q", issued.AppPasswordID)
	}
	// mail_app_password 的列序是 id, created_at, updated_at, tenant_id, account_id, label,
	// cred_cipher, app_password_id, revoked, last_used_at；第 7 列（cred_cipher）由 cipherCapture
	// 认领、不进 argList，所以这里 at(6) 就是 app_password_id。
	if pwInsert.at(6) != "" {
		t.Fatalf("落库的 app_password_id 必须是空串（上游 update 不回吐凭据 id），实际 %q", pwInsert.at(6))
	}
	if issued.Label != "手机" {
		t.Fatalf("标签应当按请求写入，实际 %q", issued.Label)
	}
	if stored == "" || ledger == "" {
		t.Fatal("cred_cipher（当前生效）与台账密文都必须写入")
	}
	if stored != ledger {
		t.Fatal("mailaccount.cred_cipher 与台账行的密文必须一致，否则目录同步会写回旧口令")
	}
	if dec, err := secret.Decrypt(stored); err != nil || dec != call.password {
		t.Fatalf("库里的密文要能解回刚发给上游的口令: err=%v", err)
	}
	assertNoSecret(t, "台账参数", pwInsert.joined())
	assertNoSecret(t, "同步日志", log.joined())
	if strings.Contains(log.joined(), call.password) || strings.Contains(pwInsert.joined(), call.password) {
		t.Fatal("落库参数里出现了明文口令")
	}
	if !strings.Contains(log.at(4), SyncKindPassword) {
		t.Fatalf("口令轮换的日志 kind 应为 %q，实际参数 %s", SyncKindPassword, log.joined())
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
	// 台账视图与响应体都不许带密文/明文之外的凭据列。
	b, _ := json.Marshal(issued)
	if strings.Contains(string(b), testCiphertext) || strings.Contains(string(b), secret.Prefix) {
		t.Fatalf("签发响应里泄漏了密文: %s", b)
	}
}

// TestIssuePasswordRefusesExpireDays：过期时间这一维度上游虽然支持 credentials.0.expiresAt，
// 但当前签名没有把它接进来。默默收下 ExpireDays 再丢掉，用户会以为口令几天后自动失效 —
// 所以必须明确拒绝，且拒绝时一个上游请求都不发。
func TestIssuePasswordRefusesExpireDays(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-1", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))

	issued, err := s.IssuePassword(ctx, idgen.ID(5001), PasswordForm{ExpireDays: 30})
	if err == nil {
		t.Fatal("不支持的过期时间必须被拒")
	}
	if issued != nil {
		t.Fatal("被拒时不能返回一次性明文")
	}
	if code := responseCode(err); code != http.StatusConflict {
		t.Fatalf("必须是 409（这是能力缺口，不是参数错误），实际 %d: %v", code, err)
	}
	if len(gw.credCalls) != 0 {
		t.Fatal("被拒时不该碰上游")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("被拒时不该写库: %v", e)
	}
}

// TestIssuePasswordUpstreamFailureKeepsLedger：上游拒绝换新口令时不许落任何库改动，
// 只留一条 failed 台账（旧口令仍然有效，用户界面必须据此说话）。
func TestIssuePasswordUpstreamFailureKeepsLedger(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-1", accountID: stAccount, failOn: "credential",
		err: &fakeUpstreamErr{msg: "stalwart: x:Account/set: Only one password credential is allowed."}}
	s, mock, ctx := newProvisionSvc(t, gw)

	var log argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	mock.ExpectExec("INSERT INTO `mail_sync_log`").
		WithArgs(captureAll(&log, 9)...).
		WillReturnResult(sqlmock.NewResult(1, 1))

	issued, err := s.IssuePassword(ctx, idgen.ID(5001), PasswordForm{})
	if err == nil {
		t.Fatal("上游失败时必须返回错误")
	}
	if issued != nil {
		t.Fatal("失败时不能返回一次性明文")
	}
	assertNoSecret(t, "错误串", err.Error())
	if len(gw.credCalls) != 1 {
		t.Fatalf("期望恰好尝试一次凭据写入，实际 %d", len(gw.credCalls))
	}
	if strings.Contains(log.joined(), gw.credCalls[0].password) {
		t.Fatal("failed 台账泄漏了新口令")
	}
	// 没有 BEGIN/UPDATE/INSERT mail_app_password 的期望：任何一次落库尝试都会让 sqlmock 报错，
	// 因而 ExpectationsWereMet + 上面的「不返回明文」共同保证旧凭据没被半改。
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// TestIssuePasswordPreconditions：未开通 / 已停用的邮箱都不许走重置，
// 且拒绝理由必须区分得开（这两个动作在界面上是两个按钮）。
func TestIssuePasswordPreconditions(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	if _, err := s.IssuePassword(ctx, idgen.ID(7001), PasswordForm{}); err == nil ||
		!strings.Contains(renderedMsg(t, err), "尚未开通") {
		t.Fatalf("未开通邮箱重置口令应被拒，实际 %v", err)
	}

	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusDisabled))
	_, err := s.IssuePassword(ctx, idgen.ID(5001), PasswordForm{})
	if err == nil {
		t.Fatal("停用邮箱重置口令应被拒")
	}
	if k := errKey(t, err); k != "error.password_disabled" {
		t.Fatalf("停用必须回 error.password_disabled，实际 %q", k)
	}
	if msg := renderedMsg(t, err); !strings.Contains(msg, "已停用") {
		t.Fatalf("文案要说明邮箱已停用，实际 %q", msg)
	}
	if len(gw.credCalls) != 0 {
		t.Fatal("前置校验没过就不该碰上游")
	}
}

// TestRevokePasswordAlwaysRefused：社区版做不到「单独吊销一把口令」，
// 这个入口必须恒返回 409 并把原因讲清楚，而不是发一次注定失败的请求。
func TestRevokePasswordAlwaysRefused(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-1", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)

	err := s.RevokePassword(ctx, idgen.ID(5001), idgen.ID(6001))
	if err == nil {
		t.Fatal("必须显式拒绝，不能假装吊销成功")
	}
	if code := responseCode(err); code != 409 {
		t.Fatalf("吊销不可用必须是 409（客户端要能区分「参数错」和「上游做不到」），实际 %d: %v", code, err)
	}
	// 拒绝必须给替代动作：这句是要给管理员看的，所以核对的是**渲染后的文案**，
	// 不是硬码字符串——文案已经搬到 config/locales，改坏或漏 key 会在这里红。
	rendered := renderedMsg(t, err)
	for _, must := range []string{"一把口令", "重置", "停用"} {
		if !strings.Contains(rendered, must) {
			t.Errorf("拒绝理由要给出替代动作，缺少 %q：%s", must, rendered)
		}
	}
	assertNoSecret(t, "拒绝串", err.Error())
	assertNoSecret(t, "渲染后的拒绝文案", rendered)
	if len(gw.credCalls) != 0 || len(gw.disableCalls) != 0 || gw.gotDomain != "" {
		t.Fatal("做不到就不该发上游请求")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("拒绝路径不该有任何 SQL: %v", e)
	}
}

// TestViewJSONShapeIsWhitelisted：白名单 DTO 里不允许出现任何凭据列。
func TestViewJSONShapeIsWhitelisted(t *testing.T) {
	b, err := json.Marshal(toView(&Mailaccount{CredCipher: "cipher-marker"}))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(b)), "cipher") {
		t.Fatalf("View 泄漏了凭据字段: %s", b)
	}
}

// TestDomainOf 覆盖邮箱 → 域名 的解析（开通时靠它定位 Stalwart 域）。
func TestDomainOf(t *testing.T) {
	cases := map[string]string{
		"Zhang@Corp.Example": "corp.example",
		"no-at-sign":         "",
		"@corp.example":      "",
		"a@":                 "",
	}
	for in, want := range cases {
		if got := domainOf(in); got != want {
			t.Errorf("domainOf(%q) = %q, 期望 %q", in, got, want)
		}
	}
}
