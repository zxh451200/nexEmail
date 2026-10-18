package mailaccount

// 凭据不外泄的负例（安全复核确认的三条泄漏路径都钉在这里）：
//
//	① s.upstreamErr 把上游 Error.Detail 拼进 *response.Error 的 Msg → handler 响应体；
//	② pushPrincipal 用「当前生效的邮箱口令」推上游，失败后进 recordSync 与 PUT /mailaccounts/:id 的响应；
//	③ sync.Worker 的 nextState 直接写 err.Error() 进 mail_sync_log.detail（补偿路径手上没有明文）。
//
// 假上游 echoGW 复刻的是**实测过的形态**：Stalwart 出错时会把提交进去的字段原样回显在 Detail 里
// （bootstrap 会把永久管理员口令原样回显，见 provision.go 的注释），所以这不是假想风险。
// 每条断言同时检查三个去处：调用方拿到的 error 串、落进台账的参数、handler 写出的响应体——
// 少测一个就等于给泄漏留一条活路。

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/gin-gonic/gin"

	"nexemail/core/tenant"
	"nexemail/internal/mail/stalwart"
	"nexemail/pkg/idgen"
)

// echoGW 是「把这一轮经手的凭据回显在 Detail 里」的假上游，实现真 Gateway 的形状，
// 所以测的就是生产走的那条调用链。
var _ Gateway = (*echoGW)(nil)

type echoGW struct {
	domainID  string
	accountID string
	gotPass   string // 这一轮发过去的明文口令（断言里当「绝不该出现的串」）
	echoAdmin string // 额外回显一把管理凭据，验证 guardSecrets 把它也算进清单
	failOn    string // "account" / "credential"
	// status 是假上游回的状态码，0 = 400。台账期望（expectSyncLogs）只在 **5xx** 的轮次里成立：
	// isClientErr（400/403/404/409）按既定语义不进补偿队列、也不写 mail_sync_log，
	// 拿 400 去断言「失败会留一行台账」是把生产规则写反了。
	status int
}

func (g *echoGW) EnsureDomain(context.Context, string) (string, error) { return g.domainID, nil }

func (g *echoGW) EnsureAccount(_ context.Context, _, _, password string) (string, error) {
	g.gotPass = password
	if g.failOn == "account" {
		return "", g.problem(password)
	}
	return g.accountID, nil
}

func (g *echoGW) SetCredential(_ context.Context, _, _, password string) error {
	if g.gotPass == "" {
		g.gotPass = password
	}
	if g.failOn == "credential" {
		return g.problem(password)
	}
	return nil
}

func (g *echoGW) DisableLogin(context.Context, string, string) error { return nil }

func (g *echoGW) SetAliases(context.Context, string, string, []string) error { return nil }

// problem 造的 Detail 同时含四种形态：原样（还裹在引号里）、全大写、整串 base64，
// 再加一把管理凭据；title/type/method 留着当「打码不许吞掉原因」的对照物。
func (g *echoGW) problem(pw string) error {
	detail := fmt.Sprintf(`password="%s" upper=%s b64=%s`, pw, strings.ToUpper(pw),
		base64.StdEncoding.EncodeToString([]byte(pw)))
	if g.echoAdmin != "" {
		detail += ` adminKey=` + g.echoAdmin
	}
	return &stalwart.Error{
		Status: g.problemStatus(),
		Method: "x:Account/set",
		Type:   "validationFailed",
		Title:  "Invalid value",
		Detail: detail,
	}
}

// problemStatus 默认 400（与实测的 validationFailed 一致），需要「失败会留台账」的轮次显式设 500。
func (g *echoGW) problemStatus() int {
	if g.status != 0 {
		return g.status
	}
	return http.StatusBadRequest
}

// mustNotContainCred 是这条负例的牙齿：任何对外可见文本里都不许出现这些凭据，
// 而且四种形态（原样 / 小写 / 大写 / base64）逐一查——只盯原样会漏掉回显变形。
func mustNotContainCred(t *testing.T, label string, text string, creds ...string) {
	t.Helper()
	for _, c := range creds {
		if c == "" {
			t.Fatalf("%s：用例没拿到这一轮的凭据，断言等于没跑", label)
		}
		for _, form := range []struct{ name, v string }{
			{"原样", c},
			{"小写", strings.ToLower(c)},
			{"大写", strings.ToUpper(c)},
			{"base64", base64.StdEncoding.EncodeToString([]byte(c))},
		} {
			if strings.Contains(text, form.v) {
				t.Fatalf("%s 泄漏了凭据（%s 形态）\n got=%q", label, form.name, redactAll(text, c))
			}
		}
	}
}

// redactAll 先把凭据抹掉再打进测试失败信息：测试输出本身也不能成为泄漏渠道。
func redactAll(text string, creds ...string) string {
	for _, c := range creds {
		if c == "" {
			continue
		}
		text = strings.ReplaceAll(text, c, "***")
	}
	return text
}

// serveWithHandler 直接把 Handler 的方法挂上路由（跳过 module.go 的鉴权与限流中间件：
// 它们不改响应体文案，本测试要盯的就是 response.Fail 写出去的那条 message）。
func serveWithHandler(t *testing.T, s *Service, method, target, body string) (int, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	e := gin.New()
	h := NewHandler(s)
	e.POST("/api/v1/mailaccounts/:id/provision", h.Provision)
	e.PUT("/api/v1/mailaccounts/:id", h.Update)
	e.POST("/api/v1/mailaccounts/:id/passwords", h.IssuePassword)
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	// 带租户的 ctx：httptest 走的不是框架中间件链，而 recordSync 写 mail_sync_log 时
	// TenantModel 要有租户才落得下去。不带它，HTTP 这一轮根本不会产生台账 INSERT，
	// 「响应与台账两头都干净」就只测到了一半。
	req = req.WithContext(tenant.With(req.Context(), idgen.ID(1)))
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	return rec.Code, rec.Body.String()
}

// expectTwoSyncLogs 让「走一次 HTTP + 走一次服务层」的两轮台账写入都被抓到同一个 argList。
func expectSyncLogs(mock sqlmock.Sqlmock, n int, a *argList) {
	for i := 0; i < n; i++ {
		mock.ExpectExec("INSERT INTO `mail_sync_log`").
			WithArgs(captureAll(a, 9)...).
			WillReturnResult(sqlmock.NewResult(int64(i+1), 1))
	}
}

// 路径①：开通时上游把刚生成的邮箱口令回显在 Detail 里。
// 一次 HTTP 调用 + 一次服务层调用，覆盖 error 串、台账参数、响应体三个去处。
func TestUpstreamEchoedMailPasswordStaysInside(t *testing.T) {
	setupSecret(t)
	const adminKey = "test-admin-key" // readyConfig() 里的 Bearer key
	gw := &echoGW{domainID: "dom-9", accountID: "acct-9", failOn: "account", echoAdmin: adminKey,
		status: http.StatusInternalServerError} // 5xx 才进台账，见 echoGW.status 的注释
	s, mock, ctx := newProvisionSvc(t, gw)

	var ledger argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	expectSyncLogs(mock, 1, &ledger)

	status, body := serveWithHandler(t, s, http.MethodPost, "/api/v1/mailaccounts/7001/provision", "")
	round1 := gw.gotPass
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	expectSyncLogs(mock, 1, &ledger)
	err := s.Provision(ctx, idgen.ID(7001)) // 第二轮：直接调服务层，断言 error 串
	round2 := gw.gotPass

	if err == nil {
		t.Fatal("上游失败时开通必须返回错误")
	}
	if round1 == "" || round2 == "" {
		t.Fatalf("假上游没收到口令（round1=%q round2=%q），用例没走到凭据创建那一步", redactAll(round1), redactAll(round2))
	}
	if round1 == round2 {
		t.Fatal("两轮开通必须各生成一把新口令")
	}
	if status != http.StatusServiceUnavailable {
		t.Fatalf("上游失败必须是 503，实际 %d: %s", status, redactAll(body, round1))
	}
	creds := []string{round1, round2, adminKey}
	mustNotContainCred(t, "handler 响应体", body, creds...)
	mustNotContainCred(t, "调用方错误串", err.Error(), creds...)
	mustNotContainCred(t, "mail_sync_log 台账参数", ledger.joined(), creds...)

	// 可读性：只替换凭据子串，不许把整条原因一起吞掉。
	for _, keep := range []string{"邮件服务返回错误", "Invalid value", "x:Account/set", "password="} {
		if !strings.Contains(body, keep) {
			t.Fatalf("响应体应当保留上游原因 %q，实际 %s", keep, redactAll(body, creds...))
		}
	}
	if !strings.Contains(ledger.at(7), "Invalid value") || !strings.Contains(ledger.at(7), "***") {
		t.Fatalf("台账 detail（第 8 个参数）要保留原因并带打码标记，实际 %q", redactAll(ledger.at(7), creds...))
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// 路径②：目录同步把**台账里当前生效的口令**（testPlain）推上游并被回显。
// 走 PUT /mailaccounts/:id：调用点（Service.Save）手上没有口令，
// 全靠错误自带的凭据清单（secretCarrier）+ guardSecrets 兜住。
func TestDirectorySyncEchoedCurrentPasswordStaysInside(t *testing.T) {
	setupSecret(t)
	const adminPass = "basic-admin-pass" // readyBasicConfig() 里的管理面 Basic 口令
	gw := &echoGW{domainID: "dom-1", accountID: stAccount, failOn: "credential", echoAdmin: adminPass,
		status: http.StatusInternalServerError}
	s, mock, _ := newTestSvc(t)
	s.cfg = readyBasicConfig()
	s.gw = gw

	var ledger argList
	mock.ExpectQuery("SELECT .* FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusDisabled))
	mock.ExpectExec("UPDATE `mailaccount`").WillReturnResult(sqlmock.NewResult(0, 1))
	expectSyncLogs(mock, 1, &ledger)

	f := `{"email":"zhang@corp.example","userId":"100","status":"enabled"}`
	status, body := serveWithHandler(t, s, http.MethodPut, "/api/v1/mailaccounts/5001", f)
	if status != http.StatusServiceUnavailable {
		t.Fatalf("目录同步失败必须让调用方知道（503），实际 %d: %s", status, redactAll(body, testPlain))
	}
	mustNotContainCred(t, "PUT 响应体", body, testPlain, adminPass)
	mustNotContainCred(t, "mail_sync_log 台账参数", ledger.joined(), testPlain, adminPass)
	if strings.Contains(ledger.joined(), testCiphertext) || strings.Contains(body, testCiphertext) {
		t.Fatal("密文也不许出现在台账或响应里")
	}
	if !strings.Contains(body, "Invalid value") {
		t.Fatalf("响应体要保留上游原因，实际 %s", redactAll(body, testPlain, adminPass))
	}
	if gw.gotPass != testPlain {
		t.Fatal("目录同步必须把台账里那把口令原样写回上游（否则这条负例没测到真实口令）")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// 路径② + ③：用户事件路径（SyncUserRows）与补偿 worker 一样拿不到口令，
// 但错误离开本包时已经是干净的，worker 的 nextState 只是转述。
func TestSyncUserRowsEchoedPasswordStaysInside(t *testing.T) {
	setupSecret(t)
	gw := &echoGW{domainID: "dom-1", accountID: stAccount, failOn: "credential"}
	s, mock, ctx := dirSvc(t, gw)

	rows := syncRows().
		AddRow(int64(3), int64(1), "c@corp.example", testUserID, StatusEnabled, testCiphertext, stAccount, "", "dom-1")
	var ledger argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(rows)
	expectSyncLogs(mock, 1, &ledger)

	pushed, _, err := s.SyncUserRows(ctx, testUserID)
	if err == nil {
		t.Fatal("上游失败必须返回错误")
	}
	if pushed != 0 {
		t.Fatalf("失败却计了 pushed=%d", pushed)
	}
	// worker 写进 detail 的就是 err.Error()（internal/mail/sync/worker.go 的 nextState）。
	mustNotContainCred(t, "worker 会写进 detail 的文本", err.Error(), testPlain)
	mustNotContainCred(t, "mail_sync_log 台账参数", ledger.joined(), testPlain)
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// 路径③：补偿重放开通时手上没有 outSecret（doProvision(ctx, id, nil)），
// 但错误在生产端就带了凭据清单，所以 worker 侧写的 detail 依然干净。
func TestRetryFromLogEchoedPasswordStaysInside(t *testing.T) {
	setupSecret(t)
	gw := &echoGW{domainID: "dom-9", accountID: "acct-9", failOn: "account"}
	s, mock, ctx := newProvisionSvc(t, gw)
	// 两条 SELECT：RetryFromLog 先自己读一次判断「是不是已经开通过」，
	// 再把同一个账号交给 doProvision，而 doProvision 会再读一次（它要保证幂等判据是最新的）。
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))

	err := s.RetryFromLog(ctx, syncTask(SyncKindProvision, "7001"))
	if err == nil {
		t.Fatal("上游失败时补偿必须返回错误")
	}
	if gw.gotPass == "" {
		t.Fatal("补偿轮次没走到凭据创建")
	}
	mustNotContainCred(t, "补偿错误串（worker 直接写进 detail）", err.Error(), gw.gotPass)
	// 补偿轮次的错误必须自带凭据清单：否则 worker 那边只能靠形态兜底。
	var carrier secretCarrier
	if !errors.As(err, &carrier) {
		t.Fatal("s.upstreamErr 生成的错误没带上凭据清单")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("补偿路径不该写台账: %v", e)
	}
}

// 路径①的口令轮换版本：一次性明文既不能进失败响应，也不能进台账。
func TestIssuePasswordEchoedNewPasswordStaysInside(t *testing.T) {
	setupSecret(t)
	const adminKey = "test-admin-key"
	gw := &echoGW{domainID: "dom-1", accountID: stAccount, failOn: "credential", echoAdmin: adminKey,
		status: http.StatusInternalServerError}
	s, mock, ctx := newProvisionSvc(t, gw)

	var ledger argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	expectSyncLogs(mock, 1, &ledger)

	status, body := serveWithHandler(t, s, http.MethodPost, "/api/v1/mailaccounts/5001/passwords", `{"label":"手机"}`)
	round1 := gw.gotPass
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	expectSyncLogs(mock, 1, &ledger)
	_, err := s.IssuePassword(ctx, idgen.ID(5001), PasswordForm{})
	round2 := gw.gotPass

	if err == nil {
		t.Fatal("上游失败时必须返回错误")
	}
	if status != http.StatusServiceUnavailable {
		t.Fatalf("重置失败必须报错，实际 %d: %s", status, redactAll(body, round1))
	}
	if strings.Contains(body, `"password":`) {
		t.Fatalf("失败响应里不许有一次性明文字段: %s", redactAll(body, round1, round2))
	}
	creds := []string{round1, round2, adminKey}
	mustNotContainCred(t, "handler 响应体", body, creds...)
	mustNotContainCred(t, "调用方错误串", err.Error(), creds...)
	mustNotContainCred(t, "mail_sync_log 台账参数", ledger.joined(), creds...)
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// 打码覆盖到的形态（做不到的部分写在 gateway.go 的 credentialNeedles 注释里）。
func TestRedactSecretsCoversKnownForms(t *testing.T) {
	const cred = "AbCd-Ef12_345678"
	cases := []struct{ name, text string }{
		{"原样", `password="` + cred + `"`},
		{"整串小写", strings.ToLower(cred)},
		{"整串大写", strings.ToUpper(cred)},
		{"标准 base64", base64.StdEncoding.EncodeToString([]byte(cred))},
		{"URL base64", base64.RawURLEncoding.EncodeToString([]byte(cred))},
		{"夹在中文里", "上游回显：" + cred + "，请核对"},
	}
	for _, tc := range cases {
		got := redactSecrets(tc.text, cred)
		if strings.Contains(got, cred) || strings.Contains(got, strings.ToUpper(cred)) ||
			strings.Contains(got, base64.StdEncoding.EncodeToString([]byte(cred))) {
			t.Errorf("%s：凭据没被打码，得到 %q", tc.name, got)
		}
		if !strings.Contains(got, redactionMark) {
			t.Errorf("%s：应当看到打码标记而不是整条消失，得到 %q", tc.name, got)
		}
	}

	// JSON 转义形态：含 " \ & 的凭据在 Go 侧（默认开 HTML escape）与 serde 侧转义结果不同，两种都要覆盖。
	const tricky = `p@ss"w\ord&1`
	for _, tc := range []struct{ name, form string }{
		{"Go 的 JSON 转义", jsonEscapeOf(tricky, true)},
		{"serde 的 JSON 转义", jsonEscapeOf(tricky, false)},
		{"原样", tricky},
	} {
		got := redactSecrets("上游回显 "+tc.form, tricky)
		if strings.Contains(got, tc.form) {
			t.Errorf("%s：JSON 转义形态没被打码: %q", tc.name, redactAll(got, tricky))
		}
	}

	// 短于 minSecretLen 的值不参与打码（否则会把普通词一起吃掉）。
	if got := redactSecrets("ab is not a secret", "ab"); strings.Contains(got, redactionMark) {
		t.Errorf("过短的值不该被当成凭据 needle: %q", got)
	}
	// 没有凭据时原样返回（只做 trim 的是 clipText，不是这里）。
	if got := redactSecrets("上游说 404", "xkcd-9000"); got != "上游说 404" {
		t.Errorf("无凭据命中时不该改文本: %q", got)
	}
}

// 打码必须在截断**之前**：先切成 500 字符会把跨边界的凭据留下半个尾巴，
// 那半个尾巴既是泄漏又是垃圾信息（这是原 safeDetail 的次序问题）。
func TestRedactHappensBeforeClip(t *testing.T) {
	const cred = "zzTopSecret9182736450"
	// 让凭据正好压在刀口上：先打码 ⇒ 标记留在窗口里、原因还在；
	// 先截断 ⇒ 半个凭据被留在 detail 里，既是泄漏也是半个词（所以断言查的是前 10 个字符）。
	text := strings.Repeat("a", 490) + cred + " 尾部原因"
	got := safeText(&fakeUpstreamErr{msg: text}, cred)
	if strings.Contains(got, cred[:10]) {
		t.Fatalf("截断把凭据切了一半并留了下来: %q", got)
	}
	if !strings.Contains(got, redactionMark) {
		t.Fatalf("应当是打码而不是整条吞掉: %q", got)
	}
}

// 截断本身必须按 rune：字节切法会把中文错误切成非法 UTF-8，写进 utf8mb4 列直接被打回。
func TestClipTextIsRuneSafe(t *testing.T) {
	got := clipText(strings.Repeat("填", 600))
	if !utf8.ValidString(got) {
		t.Fatalf("截断后不是合法 UTF-8（%d 字节，尾部 %q）", len(got), got[len(got)-6:])
	}
	if n := utf8.RuneCountInString(got); n != 501 { // 500 个「填」+ 省略号
		t.Errorf("截断长度 = %d rune, 期望 501", n)
	}
	// 短文本不动
	if short := clipText("三条短消息"); short != "三条短消息" {
		t.Errorf("短文本被改动: %q", short)
	}
}

// guardSecrets 把部署级管理凭据也算进「这一轮用过的凭据」：调用点不传也一样抹掉。
func TestGuardSecretsIncludesAdminCredentials(t *testing.T) {
	cfg := readyBasicConfig()
	cfg.SetAdminKey("guard-admin-key")
	s := NewService(nil, WithSettings(cfg))
	list := s.guardSecrets("fresh-mail-pass")
	if len(list) != 4 {
		t.Fatalf("应是 邮箱口令 + API key + Basic 口令 + user:pass 组合串，实际 %d 项: %v", len(list), redactAll(strings.Join(list, "|"), list...))
	}
	// 组合串必须进清单：Basic 头就是它的 base64，回显时凭据藏在整串里。
	if !strings.Contains(strings.Join(list, "\n"), cfg.AdminUser()) {
		t.Fatalf("Basic 组合串（user:pass）没进清单: %v", redactAll(strings.Join(list, "|"), list...))
	}
	for _, c := range list {
		for _, leaked := range []string{
			redactSecrets("上游回显 "+c, list...),
			redactSecrets("上游回显 "+base64.StdEncoding.EncodeToString([]byte(c)), list...),
			redactSecrets("上游回显 "+strings.ToUpper(c), list...),
		} {
			if strings.Contains(leaked, c) || strings.Contains(leaked, strings.ToUpper(c)) {
				t.Errorf("管理凭据没被打码: %q", redactAll(leaked, list...))
			}
		}
	}
}

// jsonEscapeOf 只做断言用的对照物（生产实现在 gateway.go）。
func jsonEscapeOf(s string, html bool) string {
	var sb strings.Builder
	enc := json.NewEncoder(&sb)
	enc.SetEscapeHTML(html)
	if err := enc.Encode(s); err != nil {
		return s
	}
	out := strings.TrimSuffix(sb.String(), "\n")
	return strings.TrimSuffix(strings.TrimPrefix(out, `"`), `"`)
}
