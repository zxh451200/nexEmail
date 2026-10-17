package mailaccount

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"go.uber.org/zap"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"

	"nexemail/core/response"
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
	stEmail     = "zhang@corp.example"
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
// stalwart_principal_id 留空：实测普通账号的管理对象 id 就是它的 JMAP accountId，
// 不再有独立的 principalId（列只是历史台账兼容）。
func accountRows(userID int64, status string) *sqlmock.Rows {
	return rowsWith(userID, status, testCiphertext)
}

func rowsWith(userID int64, status, credCipher string) *sqlmock.Rows {
	return sqlmock.NewRows([]string{
		"id", "tenant_id", "email", "user_id", "status", "quota_mb",
		"cred_cipher", "stalwart_account_id", "stalwart_principal_id", "stalwart_domain_id",
		"created_at", "updated_at",
	}).AddRow(
		int64(5001), int64(1), stEmail, userID, status, 0,
		credCipher, stAccount, "", "dom-1",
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

// responseCode 取 response.Error 的 HTTP 码；不是 response.Error 就返回 0。
func responseCode(err error) int {
	var e *response.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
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

// TestCredentialForUniformDenial ④：四种拒绝原因（不存在 / 不属于你 / 已停用 / 未开通 / 密文坏了）
// 必须给出**一模一样**的 403 文案。
// 这个接口的调用者是浏览器，文案有差别就等于把它变成账号存在性探测器。
func TestCredentialForUniformDenial(t *testing.T) {
	setupSecret(t)
	cases := []struct {
		name string
		user int64 // 请求者
		rows *sqlmock.Rows
	}{
		{"查无此行", testUserID, sqlmock.NewRows([]string{"id"})},
		{"属于别人", testUserID, accountRows(otherUserID, StatusEnabled)},
		{"已停用", testUserID, accountRows(testUserID, StatusDisabled)},
		{"未开通（无凭据列）", testUserID, rowsWith(testUserID, StatusEnabled, "")},
		{"密文解不开", testUserID, rowsWith(testUserID, StatusEnabled, "enc:v1:corrupt-corrupt-corrupt")},
	}
	var want string
	for i, tc := range cases {
		s, mock, ctx := newTestSvc(t)
		mock.MatchExpectationsInOrder(false)
		mock.ExpectQuery("mailaccount").WillReturnRows(tc.rows)
		_ = mock.ExpectExec("mailaccount").WillReturnResult(sqlmock.NewResult(0, 1))

		got, err := s.CredentialFor(ctx, tc.user, stAccount)
		if err == nil {
			t.Fatalf("%s：必须拒绝，却返回了 %q", tc.name, got)
		}
		if got != "" {
			t.Fatalf("%s：拒绝时不能返回任何凭据内容（长度 %d）", tc.name, len(got))
		}
		if code := responseCode(err); code != http.StatusForbidden {
			t.Fatalf("%s：统一拒绝必须是 403，实际 %d: %v", tc.name, code, err)
		}
		assertNoSecret(t, tc.name+"错误串", err.Error())
		if i == 0 {
			want = err.Error()
			continue
		}
		if err.Error() != want {
			t.Fatalf("%s：拒绝文案与首例不一致（存在性泄漏）\n got=%q\nwant=%q", tc.name, err.Error(), want)
		}
	}
}

// TestCredentialForHappyPath 正向：属主 + 启用才能拿到凭据。
// 实测数据面（session/jmap/upload/download）**只接受 Basic**，Bearer <邮箱口令> 一律 401，
// 所以这里的返回值形状是 `邮箱地址:口令`，由代理 base64 进 Authorization 头。
// 少一半（只给口令）或形式写错，webmail 会全线 401 —— 这条断言就是防止那种改动。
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
	if got != stEmail+":"+testPlain {
		t.Fatalf("凭据必须是 `邮箱地址:口令`，实际 %q", redact(t, got))
	}
	email, pass, found := strings.Cut(got, ":")
	if !found || email != stEmail || pass != testPlain {
		t.Fatalf("凭据拆不出「地址 + 口令」两段: %q", redact(t, got))
	}
	if strings.Contains(got, testCiphertext) || strings.Contains(got, secret.Prefix) {
		t.Fatal("返回的是密文，不是可登录的明文")
	}
	// 地址段只能出现一次冒号分隔：口令里带冒号会让 Basic 解析错位。
	if strings.Contains(pass, ":") {
		t.Fatal("口令里不许有冒号")
	}
}

// TestCredentialForEmptyAccountID：空对象 id 直接 400，且不去查库
// （否则任何人用一个空串就能把这条 SQL 打热）。
func TestCredentialForEmptyAccountID(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	if _, err := s.CredentialFor(ctx, testUserID, "   "); err == nil {
		t.Fatal("空 accountId 必须拒绝")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("不该发出任何查询: %v", e)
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
	m.Email = stEmail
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
	pw := &MailAppPassword{AccountID: m.ID, Label: "邮箱口令", CredCipher: testCiphertext}
	pwb, err := json.Marshal(pw.toPasswordView())
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecret(t, "PasswordView JSON", string(pwb))
	if strings.Contains(strings.ToLower(string(pwb)), "cipher") {
		t.Fatalf("台账视图泄漏密文字段: %s", pwb)
	}
}

// TestSyncDetailRedacted：同步日志的 detail 不能带出凭据（纵深防御）。
func TestSyncDetailRedacted(t *testing.T) {
	setupSecret(t)
	err := &fakeUpstreamErr{msg: "stalwart: x:Account/set: 失败 " + testPlain}
	d := safeDetail(err, testPlain)
	assertNoSecret(t, "sync detail", d)
	if !strings.Contains(d, "***") {
		t.Fatalf("detail 里应当把凭据打码，实际：%q", d)
	}
	// 打码不许把原因一起吞掉：运维看得懂才能处理。
	if !strings.Contains(d, "失败") {
		t.Fatalf("打码后仍要保留上游原因: %q", d)
	}
}

type fakeUpstreamErr struct{ msg string }

func (e *fakeUpstreamErr) Error() string { return e.msg }

// redact 把可能含凭据的文本打进测试失败信息前先打码，免得测试输出自己成为泄漏渠道。
func redact(t *testing.T, s string) string {
	t.Helper()
	if strings.Contains(s, testPlain) {
		return strings.ReplaceAll(s, testPlain, "***")
	}
	return s
}
