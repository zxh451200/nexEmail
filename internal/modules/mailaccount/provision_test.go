package mailaccount

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"

	"nexemail/core/secret"
	"nexemail/internal/mail/settings"
	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

// fakeGW 是 Stalwart 管理面的假实现：记录调用参数，返回可控凭据。
type fakeGW struct {
	domainID    string
	accountID   string
	principalID string
	password    string
	appPwID     string

	gotDomain   string
	gotEmail    string
	gotPrin     string
	revokeCalls []string
	quotaCalls  []int
	aliasLists  [][]string // 每次推送的全量别名列表（上游是整数组替换语义）

	failOn string // "domain" / "account" / "password" 时返回错误
	err    error
}

func (f *fakeGW) EnsureDomain(_ context.Context, domain string) (string, error) {
	f.gotDomain = domain
	if f.failOn == "domain" {
		return "", f.err
	}
	return f.domainID, nil
}

func (f *fakeGW) EnsureAccount(_ context.Context, _, email, _ string) (string, string, error) {
	f.gotEmail = email
	if f.failOn == "account" {
		return "", "", f.err
	}
	return f.accountID, f.principalID, nil
}

func (f *fakeGW) CreateAppPassword(_ context.Context, principalID, _ string, _ int) (string, string, error) {
	f.gotPrin = principalID
	if f.failOn == "password" {
		return "", "", f.err
	}
	return f.password, f.appPwID, nil
}

func (f *fakeGW) RevokeAppPassword(_ context.Context, id string) error {
	f.revokeCalls = append(f.revokeCalls, id)
	return f.err
}

func (f *fakeGW) SetQuota(_ context.Context, _ string, quotaMB int) error {
	f.quotaCalls = append(f.quotaCalls, quotaMB)
	return f.err
}

func (f *fakeGW) SetAliases(_ context.Context, _ string, list []string) error {
	f.aliasLists = append(f.aliasLists, append([]string(nil), list...))
	return f.err
}

func (f *fakeGW) callsUpstreamWithCredential() bool {
	return strings.Contains(f.gotEmail+f.gotPrin+f.gotDomain, f.password)
}

// freshAccountRows 是尚未开通（没有凭据列）的账号行。
func freshAccountRows(status string) *sqlmock.Rows {
	return sqlmock.NewRows([]string{"id", "tenant_id", "email", "user_id", "status", "quota_mb", "created_at", "updated_at"}).
		AddRow(int64(7001), int64(1), "li@corp.example", testUserID, status, 500, time.Now(), time.Now())
}

func readyConfig() *settings.Config {
	cfg := settings.Defaults()
	cfg.URL = "https://mail.test"
	cfg.SetAdminKey("test-admin-key")
	return cfg
}

func newProvisionSvc(t *testing.T, gw Gateway) (*Service, sqlmock.Sqlmock, context.Context) {
	t.Helper()
	s, mock, ctx := newTestSvc(t)
	s.cfg = readyConfig()
	s.gw = gw
	return s, mock, ctx
}

// cipherCapture 断言 cred_cipher 那一列写入的是 enc:v1: 密文，并把值留给上层做解密回环校验。
type cipherCapture struct{ dest *string }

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

// TestProvisionStoresOnlyCiphertext 覆盖完整开通链路：上游参数正确、账号行 + 口令台账 + 成功日志
// 按序落库，并且库里的凭据列一定是密文（明文一次都不落库、不出接口）。
func TestProvisionStoresOnlyCiphertext(t *testing.T) {
	setupSecret(t)
	const plain = "Fresh-AppPassword-0x9c1"
	gw := &fakeGW{domainID: "dom-9", accountID: "acct-9", principalID: "prin-9", password: plain, appPwID: "apw-9"}
	s, mock, ctx := newProvisionSvc(t, gw)

	// 生产环境里框架的租户插件（core/database/database.go:39 注册）会再追加 tenant_id 条件；
	// sqlmock 装的这个 DB 挂不上未导出的插件，所以断言只到 id 为止。
	var stored string
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectBegin()
	mock.ExpectExec("UPDATE `mailaccount`").WithArgs(
		cipherCapture{&stored}, // cred_cipher
		sqlmock.AnyArg(),       // last_sync_at
		"acct-9", "dom-9", "prin-9",
		sqlmock.AnyArg(), // updated_at（gorm 自动补）
		int64(7001),      // WHERE id
	).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectExec("INSERT INTO `mail_app_password`").WillReturnResult(sqlmock.NewResult(1, 1))
	mock.ExpectCommit()
	mock.ExpectExec("INSERT INTO `mail_sync_log`").WillReturnResult(sqlmock.NewResult(1, 1))

	if err := s.Provision(ctx, idgen.ID(7001)); err != nil {
		t.Fatalf("开通应当成功: %v", err)
	}
	if gw.gotDomain != "corp.example" || gw.gotEmail != "li@corp.example" || gw.gotPrin != "prin-9" {
		t.Fatalf("上游调用参数不对: domain=%q email=%q prin=%q", gw.gotDomain, gw.gotEmail, gw.gotPrin)
	}
	if len(gw.quotaCalls) != 1 || gw.quotaCalls[0] != 500 {
		t.Fatalf("配额应按 quota_mb 下发，实际 %v", gw.quotaCalls)
	}
	if stored == "" {
		t.Fatal("没有捕获到 cred_cipher 的写入，说明这条 UPDATE 未按预期发生")
	}
	if strings.Contains(stored, plain) {
		t.Fatal("明文凭据被写进了数据库")
	}
	got, err := secret.Decrypt(stored)
	if err != nil || got != plain {
		t.Fatalf("库里存的密文应当能解回刚签发的口令（err=%v）", err)
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
	if gw.callsUpstreamWithCredential() {
		t.Fatal("把口令当参数发给了上游")
	}
}

// TestProvisionFailureWritesFailedLedger：上游失败要留 failed 台账，交给补偿 worker 重试。
func TestProvisionFailureWritesFailedLedger(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{
		domainID: "d", principalID: "p", appPwID: "x", password: "Should-Never-Leak-1234",
		failOn: "account", err: &fakeUpstreamErr{msg: "stalwart: x:Account/set: 域不存在 [http 404]"},
	}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectExec("INSERT INTO `mail_sync_log`").WillReturnResult(sqlmock.NewResult(1, 1))

	err := s.Provision(ctx, idgen.ID(7001))
	if err == nil {
		t.Fatal("上游失败时开通必须返回错误")
	}
	assertNoSecret(t, "返回错误", err.Error())
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("失败也要写 failed 台账: %v", e)
	}
}

// TestProvisionNotConfigured：配置不齐时明确失败（503），不 panic、也不进补偿队列。
func TestProvisionNotConfigured(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	s.cfg = settings.Defaults() // 没有 URL / adminKey
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	err := s.Provision(ctx, idgen.ID(7001))
	if err == nil {
		t.Fatal("未配置时必须失败")
	}
	if !strings.Contains(err.Error(), "邮件服务") {
		t.Fatalf("错误应指明邮件服务未配置，实际 %q", err.Error())
	}
}

// TestProvisionTwiceIsRejected：已开通账号再次开通返回冲突，绝不静默轮换凭据。
func TestProvisionTwiceIsRejected(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "d", accountID: "a", principalID: "p", password: "irrelevant-secret", appPwID: "x"}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	err := s.Provision(ctx, idgen.ID(5001))
	if err == nil || !strings.Contains(err.Error(), "已开通") {
		t.Fatalf("已开通账号必须返回冲突提示，实际 %v", err)
	}
	assertNoSecret(t, "错误串", err.Error())
}

// TestRetryFromLogSkipsProvisioned：补偿遇到「其实已开通」的账号直接结案，不轮换凭据。
func TestRetryFromLogSkipsProvisioned(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "d", accountID: "a", principalID: "p", password: "irrelevant-secret", appPwID: "x"}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	if err := s.RetryFromLog(ctx, syncworker.Task{ID: 1, TenantID: 1, Kind: SyncKindProvision, Target: "5001"}); err != nil {
		t.Fatalf("已开通账号的补偿应当直接成功: %v", err)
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
