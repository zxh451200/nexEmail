package mailaccount

import (
	"testing"

	"github.com/DATA-DOG/go-sqlmock"

	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

// 补偿 worker 跑在 tenant.Skip 的 ctx 上，而框架的租户插件先看 Skip 再看租户：
// 在它的 ctx 上叠 tenant.With 等于没叠（读写不受租户过滤，新写的台账还会带 tenant_id=0）。
// retryContext 必须换一个干净的 ctx 来承载日志行自己的租户。
func TestRetryContextCarriesTenantWithoutSkip(t *testing.T) {
	skipped := tenant.Skip(tenant.With(t.Context(), idgen.ID(1)))
	got := retryContext(4242)
	if !tenant.Skipped(skipped) {
		t.Fatal("前提不成立：示例 ctx 应当是 Skip 状态")
	}
	if tenant.Skipped(got) {
		t.Fatal("retryContext 还带着 tenant.Skip，补偿路径将不受租户过滤")
	}
	id, ok := tenant.From(got)
	if !ok || int64(id) != 4242 {
		t.Fatalf("租户没还原：id=%v ok=%v", id, ok)
	}
}

// 在表单里停用邮箱必须真的把「不能登录」推给邮件服务：只在用户事件路径上推是不够的。
func TestSaveStatusChangeDisablesUpstreamLogin(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-9", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectQuery("SELECT .* FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	mock.ExpectExec("UPDATE `mailaccount`").WillReturnResult(sqlmock.NewResult(0, 1))

	f := Form{Email: "zhang@corp.example", UserID: idgen.ID(testUserID), Status: StatusDisabled}
	if _, err := s.Save(ctx, idgen.ID(5001), f); err != nil {
		t.Fatalf("停用应当成功: %v", err)
	}
	if len(gw.disableCalls) != 1 {
		t.Fatalf("停用必须清空上游凭据（DisableLogin），实际 %d 次", len(gw.disableCalls))
	}
	if gw.disableCalls[0].domainID != "dom-1" || gw.disableCalls[0].accountID != stAccount {
		t.Fatalf("停用打到了错误的目标: %+v", gw.disableCalls[0])
	}
	if len(gw.credCalls) != 0 {
		t.Fatalf("停用不该写新凭据: %d 次", len(gw.credCalls))
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Errorf("SQL 期望未满足: %v", e)
	}
}

// 状态改回启用 → 把台账里那把口令写回去（社区版只有一把凭据，没有「重新签发」可言）。
func TestSaveStatusChangeEnablesUpstreamLogin(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-9", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectQuery("SELECT .* FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusDisabled))
	mock.ExpectExec("UPDATE `mailaccount`").WillReturnResult(sqlmock.NewResult(0, 1))

	f := Form{Email: "zhang@corp.example", UserID: idgen.ID(testUserID), Status: StatusEnabled}
	if _, err := s.Save(ctx, idgen.ID(5001), f); err != nil {
		t.Fatalf("启用应当成功: %v", err)
	}
	if len(gw.credCalls) != 1 || len(gw.disableCalls) != 0 {
		t.Fatalf("启用应只走 SetCredential: cred=%d disable=%d", len(gw.credCalls), len(gw.disableCalls))
	}
	if gw.credCalls[0].password == "" || gw.credCalls[0].domainID != "dom-1" {
		t.Fatalf("写回的凭据不对: %+v", gw.credCalls[0])
	}
}

// 状态没变就不要碰上游：每次编辑邮箱都发一次管理请求是纯粹的噪音。
func TestSaveWithoutStatusChangeDoesNotTouchUpstream(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-9", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectQuery("SELECT .* FROM `mailaccount`").WillReturnRows(accountRows(testUserID, StatusEnabled))
	mock.ExpectExec("UPDATE `mailaccount`").WillReturnResult(sqlmock.NewResult(0, 1))

	f := Form{Email: "zhang@corp.example", UserID: idgen.ID(testUserID), DisplayName: "老张", Status: StatusEnabled}
	if _, err := s.Save(ctx, idgen.ID(5001), f); err != nil {
		t.Fatalf("改显示名应当成功: %v", err)
	}
	if len(gw.credCalls)+len(gw.disableCalls) != 0 {
		t.Fatalf("状态没变却推了上游: cred=%d disable=%d", len(gw.credCalls), len(gw.disableCalls))
	}
}

// 未开通的行（没有域/账号 id）：跳过，不报错，也不留补偿台账。
func TestSaveStatusChangeSkipsUnprovisionedRow(t *testing.T) {
	setupSecret(t)
	gw := &fakeGW{domainID: "dom-9", accountID: stAccount}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectQuery("SELECT .* FROM `mailaccount`").WillReturnRows(freshAccountRows(StatusEnabled))
	mock.ExpectExec("UPDATE `mailaccount`").WillReturnResult(sqlmock.NewResult(0, 1))

	f := Form{Email: "li@corp.example", UserID: idgen.ID(testUserID), Status: StatusDisabled}
	if _, err := s.Save(ctx, idgen.ID(7001), f); err != nil {
		t.Fatalf("未开通的行不该报错: %v", err)
	}
	if len(gw.credCalls)+len(gw.disableCalls) != 0 {
		t.Fatalf("未开通不该调上游: cred=%d disable=%d", len(gw.credCalls), len(gw.disableCalls))
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Errorf("不该有补偿台账写入: %v", e)
	}
}
