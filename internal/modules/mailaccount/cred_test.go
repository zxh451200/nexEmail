package mailaccount

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"go.uber.org/zap"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"

	"nexemail/core/secret"
	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

// 测试用的固定材料：一把明文凭据 + 它的密文（用固定主密钥现算，保证不硬编码）。
const (
	testPlain   = "S3cr3t-AppPassword-9f2c"
	testUserID  = int64(100)
	otherUserID = int64(999)
	stAccount   = "acct-stalwart-1"
)

var testCiphertext string

func setupSecret(t *testing.T) {
	t.Helper()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	c, err := secret.New(key)
	if err != nil {
		t.Fatal(err)
	}
	old := secret.Default()
	secret.SetDefault(c)
	t.Cleanup(func() { secret.SetDefault(old) })
	ct, err := c.Encrypt(testPlain)
	if err != nil {
		t.Fatal(err)
	}
	testCiphertext = ct
}

func newTestSvc(t *testing.T) (*Service, sqlmock.Sqlmock, context.Context) {
	t.Helper()
	if err := idgen.Init(1); err != nil {
		t.Fatal(err)
	}
	sqlDB, mock, err := sqlmock.New()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	db, err := gorm.Open(mysql.New(mysql.Config{Conn: sqlDB, SkipInitializeWithVersion: true}),
		&gorm.Config{DisableAutomaticPing: true, SkipDefaultTransaction: true, Logger: nil})
	if err != nil {
		t.Fatal(err)
	}
	s := NewService(db, WithLogger(zap.NewNop()))
	return s, mock, tenant.With(context.Background(), idgen.ID(1))
}

// accountRows 造一行邮箱：cred_cipher 里是真密文，用来验证它不会外泄。
func accountRows(userID int64, status string) *sqlmock.Rows {
	return sqlmock.NewRows([]string{
		"id", "tenant_id", "email", "user_id", "status", "quota_mb",
		"cred_cipher", "stalwart_account_id", "stalwart_principal_id", "stalwart_domain_id",
		"created_at", "updated_at",
	}).AddRow(
		int64(5001), int64(1), "zhang@corp.example", userID, status, 0,
		testCiphertext, stAccount, "prin-1", "dom-1",
		time.Now(), time.Now(),
	)
}

// assertNoSecret 断言任何对外可见的文本里既没有明文凭据也没有密文。
func assertNoSecret(t *testing.T, label, s string) {
	t.Helper()
	if strings.Contains(s, testPlain) {
		t.Fatalf("%s 泄漏了明文凭据: %s", label, s)
	}
	if strings.Contains(s, testCiphertext) {
		t.Fatalf("%s 泄漏了凭据密文: %s", label, s)
	}
}

// TestCredentialForWrongOwner ①：stalwart_account_id 属于别人 → 必须拒绝，且错误串不含凭据。
func TestCredentialForWrongOwner(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	mock.ExpectQuery("mailaccount").WillReturnRows(accountRows(otherUserID, StatusEnabled))

	got, err := s.CredentialFor(ctx, testUserID, stAccount)
	if err == nil {
		t.Fatalf("越权取凭据必须失败，实际返回了凭据（长度 %d）", len(got))
	}
	if got != "" {
		t.Fatal("越权时不能返回任何凭据内容")
	}
	assertNoSecret(t, "错误串", err.Error())
}

// TestCredentialForDisabled ②：账号停用 → 必须拒绝。
func TestCredentialForDisabled(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	mock.ExpectQuery("mailaccount").WillReturnRows(accountRows(testUserID, StatusDisabled))

	got, err := s.CredentialFor(ctx, testUserID, stAccount)
	if err == nil {
		t.Fatalf("停用账号取凭据必须失败，实际长度 %d", len(got))
	}
	if got != "" {
		t.Fatal("停用账号不能返回凭据")
	}
	assertNoSecret(t, "错误串", err.Error())
}

// TestCredentialForHappyPath 正向：属主 + 启用才能拿到解密后的明文。
func TestCredentialForHappyPath(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	mock.ExpectQuery("mailaccount").WillReturnRows(accountRows(testUserID, StatusEnabled))
	// last_used_at 是异步节流写入，允许发生也允许失败，不影响断言。
	mock.MatchExpectationsInOrder(false)
	_ = mock.ExpectExec("mailaccount").WillReturnResult(sqlmock.NewResult(0, 1))

	got, err := s.CredentialFor(ctx, testUserID, stAccount)
	if err != nil {
		t.Fatalf("属主且启用时应当取到凭据: %v", err)
	}
	if got != testPlain {
		t.Fatalf("取到的凭据不是原始明文")
	}
}

// TestCredentialForNotFound：查不到行也走统一拒绝，不泄露存在性。
func TestCredentialForNotFound(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	mock.ExpectQuery("mailaccount").WillReturnRows(sqlmock.NewRows([]string{"id"}))

	if _, err := s.CredentialFor(ctx, testUserID, "no-such-account"); err == nil {
		t.Fatal("不存在的账号必须失败")
	}
}

// TestDTOsCarryNoCredential ③：View / Form / 模型本身的 JSON 序列化里不含明文与密文。
func TestDTOsCarryNoCredential(t *testing.T) {
	setupSecret(t)
	m := &Mailaccount{}
	m.ID = idgen.ID(5001)
	m.Email = "zhang@corp.example"
	m.UserID = idgen.ID(testUserID)
	m.Status = StatusEnabled
	m.CredCipher = testCiphertext
	m.StalwartAccountID = stAccount

	view := toView(m)
	vb, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecret(t, "View JSON", string(vb))
	if strings.Contains(strings.ToLower(string(vb)), "cred") {
		t.Fatalf("View 的字段名里出现了 cred 字样，说明白名单被破坏: %s", vb)
	}

	fb, err := json.Marshal(Form{Email: m.Email, UserID: m.UserID, Status: m.Status})
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecret(t, "Form JSON", string(fb))

	mb, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecret(t, "模型 JSON", string(mb))
	if strings.Contains(string(mb), "cred_cipher") {
		t.Fatalf("模型上 cred_cipher 必须是 json:\"-\": %s", mb)
	}

	// 口令台账同理。
	pw := &MailAppPassword{AccountID: m.ID, Label: "默认口令", CredCipher: testCiphertext, AppPasswordID: "apw-1"}
	pwb, err := json.Marshal(pw.toPasswordView())
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecret(t, "PasswordView JSON", string(pwb))
}

// TestSyncDetailRedacted：同步日志的 detail 不能带出凭据（纵深防御）。
func TestSyncDetailRedacted(t *testing.T) {
	setupSecret(t)
	err := &fakeUpstreamErr{msg: "stalwart: x:AppPassword/set: 失败 " + testPlain}
	d := safeDetail(err, testPlain)
	assertNoSecret(t, "sync detail", d)
	if !strings.Contains(d, "***") {
		t.Fatalf("detail 里应当把凭据打码，实际：%q", d)
	}
}

type fakeUpstreamErr struct{ msg string }

func (e *fakeUpstreamErr) Error() string { return e.msg }
