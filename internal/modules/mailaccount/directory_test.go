package mailaccount

// 目录同步（NexAdmin 用户状态 → 这个邮箱能不能登录）的断言。
//
// SCIM 是企业版专属（实测 /scim/v2/Users 直接 403 "only available in the Enterprise edition"），
// 所以这里走的是管理面对象，形状由实测决定：
//   - 停用 = DisableLogin(domainId, accountId)：credentials 置空，Basic 立刻 401，
//     但账号、别名与邮件都还在 —— 这就是「停用不删号」；
//   - 启用 = SetCredential(domainId, accountId, 台账里解密出来的那把口令)：
//     社区版每账号只有一把 Password，所以只能写回原口令，绝不能凭空造一把；
//   - 本地未开通（没有域/账号 id）的行是「还没轮到它」，跳过而不是失败；
//   - 同步日志的 kind 是 "principal"（旧值 "scim" 已随 SCIM 一起作废）。

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"
	"go.uber.org/zap"

	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

func acct(id int64, email, status, stalwartID string) Mailaccount {
	m := Mailaccount{Email: email, Status: status}
	m.ID = idgen.ID(id)
	m.StalwartAccountID = stalwartID
	return m
}

// provisionedAcct 造一行「已开通」的邮箱：域 id + 账号 id + 台账密文齐备。
func provisionedAcct(id int64, email, status, domainID, accountID string) Mailaccount {
	m := acct(id, email, status, accountID)
	m.StalwartDomainID = domainID
	m.CredCipher = testCiphertext
	return m
}

func dirSvc(t *testing.T, gw Gateway) (*Service, sqlmock.Sqlmock, context.Context) {
	t.Helper()
	s, mock, ctx := newTestSvc(t)
	s.cfg = readyConfig()
	s.gw = gw
	s.log = zap.NewNop()
	return s, mock, ctx
}

// 推送计划决定「谁会被推、推成什么状态」，是目录同步唯一需要判对的业务规则。
func TestPlanPrincipalPush(t *testing.T) {
	rows := []Mailaccount{
		acct(1, "a@x.example", "enabled", "acct-a"),
		acct(2, "b@x.example", "disabled", "acct-b"),
		acct(3, "c@x.example", "enabled", ""),  // 从未开通
		acct(4, "d@x.example", "", "acct-d"),   // 状态空 = 启用
		acct(5, "e@x.example", "正常", "acct-e"), // 兼容中文状态值
	}
	plan := planPrincipalPush(rows)
	if len(plan) != 4 {
		t.Fatalf("plan 长度 = %d，期望 4（未开通的 c 要被跳过）：%+v", len(plan), plan)
	}
	for _, p := range plan {
		if p.row.Email == "c@x.example" {
			t.Fatal("未开通的行被排进推送计划")
		}
		want := p.row.Email != "b@x.example"
		if p.active != want {
			t.Errorf("%s active = %v, 期望 %v（以本地状态为准）", p.row.Email, p.active, want)
		}
	}
}

// 只有旧台账（stalwart_principal_id）没有 accountId 的历史行也要进计划：
// 计划阶段的漏行等于这个邮箱的停用永远推不上去。真正的「能不能推」由 pushPrincipal 判定。
func TestPlanPrincipalPushCoversLegacyRows(t *testing.T) {
	legacy := Mailaccount{Email: "old@x.example", Status: StatusDisabled}
	legacy.ID = idgen.ID(9)
	legacy.StalwartPrincipalID = "prin-old"
	plan := planPrincipalPush([]Mailaccount{legacy})
	if len(plan) != 1 || plan[0].active {
		t.Fatalf("历史行要进计划且以本地状态为准: %+v", plan)
	}
}

// 补偿重试必须幂等：同一个计划重跑两次，结果一致。
func TestPlanPrincipalPushIsIdempotent(t *testing.T) {
	rows := []Mailaccount{acct(1, "a@x.example", "disabled", "acct-a")}
	first := planPrincipalPush(rows)
	second := planPrincipalPush(rows)
	if len(first) != len(second) || first[0].active != second[0].active || first[0].row.Email != second[0].row.Email {
		t.Fatalf("两次计划不一致: %+v vs %+v", first, second)
	}
}

// 「还没开通」不是错误，其它错误才是：这条判断决定了补偿队列会不会被垃圾记录塞满。
func TestIsNotProvisioned(t *testing.T) {
	if !isNotProvisioned(errNotProvisioned) {
		t.Error("errNotProvisioned 应算「没得推」")
	}
	if isNotProvisioned(errors.New("上游 500")) {
		t.Error("真错误不该被吞成缺失")
	}
	if isNotProvisioned(nil) {
		t.Error("nil 不是缺失")
	}
}

// 停用必须走 DisableLogin（清空凭据 = 登录失效但邮箱保留），
// 且**绝不**调用 SetCredential —— 停用时还写口令上去等于没停用。
// 实测依据：credentials={} 之后 Basic 立刻 401，而账号、别名与邮件都还在。
func TestPushPrincipalDisabledClearsCredential(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, _, ctx := dirSvc(t, gw)
	m := provisionedAcct(5001, stEmail, StatusDisabled, "dom-1", stAccount)

	if err := s.pushPrincipal(ctx, &m, false); err != nil {
		t.Fatalf("停用应当成功: %v", err)
	}
	if len(gw.disableCalls) != 1 {
		t.Fatalf("DisableLogin 调用 %d 次，期望恰好 1 次", len(gw.disableCalls))
	}
	call := gw.disableCalls[0]
	if call.domainID != "dom-1" || call.accountID != stAccount {
		t.Fatalf("停用必须带 domainId + accountId（实测 update 必填 domainId）: %+v", call)
	}
	if call.password != "" {
		t.Fatal("停用不许再提交任何口令")
	}
	if len(gw.credCalls) != 0 {
		t.Fatalf("停用却写了凭据: %+v", gw.credCalls)
	}
}

// 启用必须把**台账里那把口令**原样写回（SetCredential），不能新生成、不能写空：
// 社区版一个账号只有一把 Password，写错就等于把用户的登录凭据换掉。
func TestPushPrincipalEnabledWritesBackLedgerPassword(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, _, ctx := dirSvc(t, gw)
	m := provisionedAcct(5001, stEmail, StatusEnabled, "dom-1", stAccount)

	if err := s.pushPrincipal(ctx, &m, true); err != nil {
		t.Fatalf("启用应当成功: %v", err)
	}
	if len(gw.credCalls) != 1 || len(gw.disableCalls) != 0 {
		t.Fatalf("启用应恰好写一次凭据且不澄清: cred=%d disable=%d", len(gw.credCalls), len(gw.disableCalls))
	}
	call := gw.credCalls[0]
	if call.password != testPlain {
		t.Fatal("启用的口令必须是台账密文解出来的那一把，不能是新生成的")
	}
	if call.domainID != "dom-1" || call.accountID != stAccount {
		t.Fatalf("参数不对: %+v", call)
	}
	if len(call.password) < 16 {
		t.Fatalf("写回的口令长度不对: %d", len(call.password))
	}
}

// 台账坏掉（密文解不开）时宁可不推：向上游写一把空口令会让账号「看似启用实则登不进」。
// 错误文本里也不许出现密文。
func TestPushPrincipalUnreadableCredentialRefusesToPush(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, _, ctx := dirSvc(t, gw)
	m := provisionedAcct(5001, stEmail, StatusEnabled, "dom-1", stAccount)
	m.CredCipher = "enc:v1:not-a-valid-ciphertext-at-all"

	err := s.pushPrincipal(ctx, &m, true)
	if err == nil {
		t.Fatal("解不开台账密文时必须失败")
	}
	assertNoSecret(t, "错误串", err.Error())
	if len(gw.credCalls) != 0 || len(gw.disableCalls) != 0 {
		t.Fatal("解不开凭据时一个写请求都不该发")
	}

	// 没有凭据列 = 还没开通，按「跳过」处理。
	m2 := provisionedAcct(5002, "li@corp.example", StatusEnabled, "dom-1", "acct-2")
	m2.CredCipher = ""
	if err := s.pushPrincipal(ctx, &m2, true); !isNotProvisioned(err) {
		t.Fatalf("没有凭据列应当算未开通，得到 %v", err)
	}
}

// 未开通的行是跳过而不是失败：它会把 pushed/skipped 计一次，且不进补偿队列。
// 若写成了 error，SyncUserRows 会给每一行新用户的邮箱刷一条 failed 台账。
func TestSyncUserRowsSkipsUnprovisioned(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, mock, ctx := dirSvc(t, gw)
	rows := syncRows().
		// 完全没开通过：连对象 id 都没有，不进计划，pushed/skipped 都不计。
		AddRow(int64(1), int64(1), "a@corp.example", testUserID, StatusEnabled, "", "", "", "").
		// 有 accountId 但没有 domainId：实测 update 与别名条目都必需 domainId → 只能跳过。
		AddRow(int64(2), int64(1), "b@corp.example", testUserID, StatusEnabled, "", stAccount, "", "").
		// 只有旧台账的 principalId：进计划，但同样推不动。
		AddRow(int64(6), int64(1), "f@corp.example", testUserID, StatusEnabled, "", "", "prin-old", "")
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(rows)

	pushed, skipped, err := s.SyncUserRows(ctx, testUserID)
	if err != nil {
		t.Fatalf("未开通不该报错: %v", err)
	}
	if pushed != 0 || skipped != 2 {
		t.Fatalf("pushed=%d skipped=%d，期望 0/2（第一行进不了计划）", pushed, skipped)
	}
	if len(gw.credCalls) != 0 || len(gw.disableCalls) != 0 {
		t.Fatal("没得推的行不许碰上游")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("跳过不该写同步日志: %v", e)
	}
}

func syncRows() *sqlmock.Rows {
	return sqlmock.NewRows([]string{
		"id", "tenant_id", "email", "user_id", "status",
		"cred_cipher", "stalwart_account_id", "stalwart_principal_id", "stalwart_domain_id",
	})
}

// 推送失败要落 kind="principal" 的 failed 台账（旧值 "scim" 已随 SCIM 包一起作废），
// 且 detail 里不许有口令。
func TestSyncUserRowsFailureRecordsPrincipalKind(t *testing.T) {
	setupSecret(t)
	want := errors.New("stalwart: x:Account/set: Only one password credential is allowed.")
	gw := &fakeGW{failOn: "credential", err: want}
	s, mock, ctx := dirSvc(t, gw)

	rows := syncRows().AddRow(int64(3), int64(1), "c@corp.example", testUserID, StatusEnabled, testCiphertext, stAccount, "", "dom-1")
	var log argList
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(rows)
	mock.ExpectExec("INSERT INTO `mail_sync_log`").
		WithArgs(captureAll(&log, 9)...).
		WillReturnResult(sqlmock.NewResult(1, 1))

	pushed, skipped, err := s.SyncUserRows(ctx, testUserID)
	if err == nil {
		t.Fatal("上游失败必须返回错误")
	}
	if pushed != 0 || skipped != 0 {
		t.Fatalf("pushed=%d skipped=%d，期望 0/0", pushed, skipped)
	}
	assertNoSecret(t, "错误串", err.Error())
	if !log.has(SyncKindPrincipal) {
		t.Fatalf("同步日志 kind 必须是 %q，实际参数: %s", SyncKindPrincipal, log.joined())
	}
	if strings.Contains(log.joined(), testPlain) {
		t.Fatal("台账里出现了明文口令")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("失败必须落一条待补偿日志: %v", e)
	}
}

// SetPrincipalActive 以本地 status 为准：后台把邮箱停用后，补偿重放多少次都还是停用。
func TestSetPrincipalActiveFollowsLocalStatus(t *testing.T) {
	setupSecret(t)
	for _, tc := range []struct {
		status string
		expect func(*fakeGW) bool
		name   string
	}{
		{StatusDisabled, func(g *fakeGW) bool { return len(g.disableCalls) == 1 && len(g.credCalls) == 0 }, "停用→清空凭据"},
		{StatusEnabled, func(g *fakeGW) bool { return len(g.credCalls) == 1 && len(g.disableCalls) == 0 }, "启用→写回凭据"},
	} {
		gw := &fakeGW{}
		s, mock, ctx := dirSvc(t, gw)
		mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(rowsWith(testUserID, tc.status, testCiphertext))
		if err := s.SetPrincipalActive(ctx, idgen.ID(5001)); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if !tc.expect(gw) {
			t.Fatalf("%s: 上游调用形状不对 cred=%d disable=%d", tc.name, len(gw.credCalls), len(gw.disableCalls))
		}
		if tc.status == StatusEnabled && gw.credCalls[0].password != testPlain {
			t.Fatal("启用写回的口令必须是台账里那一把")
		}
	}
}

// 用户被删除：本地行先停用，再推目录（DisableLogin），绝不删号。
// 「删号会连带销毁邮件」必须是人的决定，所以这一条是数据保全的闸。
func TestDisableUserAccountsDisablesLoginNotDelete(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, mock, ctx := dirSvc(t, gw)

	mock.ExpectExec("UPDATE `mailaccount`").WillReturnResult(sqlmock.NewResult(0, 1))
	rows := syncRows().AddRow(int64(4), int64(1), "d@corp.example", testUserID, StatusDisabled, testCiphertext, stAccount, "", "dom-1")
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(rows)

	n, err := s.DisableUserAccounts(ctx, testUserID)
	if err != nil {
		t.Fatalf("停用流程应成功: %v", err)
	}
	if n != 1 {
		t.Fatalf("应报告停用了 1 行，实际 %d", n)
	}
	if len(gw.disableCalls) != 1 {
		t.Fatalf("期望调用 DisableLogin 一次（清空凭据、保留邮箱），实际 %d 次", len(gw.disableCalls))
	}
	if gw.disableCalls[0].domainID != "dom-1" || gw.disableCalls[0].accountID != stAccount {
		t.Fatalf("停用参数不对: %+v", gw.disableCalls[0])
	}
	if len(gw.credCalls) != 0 {
		t.Fatal("停用不许写凭据")
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足（不该有 DELETE 语句）: %v", e)
	}
}

// RetryFromLog 认 kind="principal" 的日志，按本地状态重放（幂等）。
func TestRetryFromLogPrincipalKind(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{}
	s, mock, ctx := dirSvc(t, gw)
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(rowsWith(testUserID, StatusDisabled, testCiphertext))

	if err := s.RetryFromLog(ctx, syncTask(SyncKindPrincipal, "5001")); err != nil {
		t.Fatalf("principal 类型的补偿应可重放: %v", err)
	}
	if len(gw.disableCalls) != 1 {
		t.Fatalf("重放应按本地状态停用，实际 disable=%d", len(gw.disableCalls))
	}
	if gw.disableCalls[0].domainID != "dom-1" || gw.disableCalls[0].accountID != stAccount {
		t.Fatalf("重放也要带 domainId: %+v", gw.disableCalls[0])
	}

	// 目标不是合法 ID 就没有可重放的动作，直接报错而不是猜一个账号（猜=推别人的号）。
	for _, bad := range []string{"", "abc", "0"} {
		if err := s.RetryFromLog(ctx, syncTask(SyncKindPrincipal, bad)); err == nil {
			t.Errorf("target %q 应当被拒", bad)
		}
	}
	// 旧值 "scim" 已经随 SCIM 包作废：这类历史记录不可重放，交回 ErrNoRetry，
	// 否则 worker 会永远重试一批上游根本不再支持的条目。
	if err := s.RetryFromLog(ctx, syncTask("scim", "5001")); !errors.Is(err, syncworker.ErrNoRetry) {
		t.Fatalf("kind=scim 应返回 ErrNoRetry，实际 %v", err)
	}
}

func syncTask(kind, target string) syncworker.Task {
	return syncworker.Task{ID: 1, TenantID: 1, Kind: kind, Target: target}
}
