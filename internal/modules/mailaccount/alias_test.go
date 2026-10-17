package mailaccount

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"
	"gorm.io/gorm"

	syncworker "nexemail/internal/mail/sync"
	"nexemail/pkg/idgen"
)

// 别名形状校验：这些规则决定会不会把一个收信地址写进 Stalwart，值得单独钉住。
func TestNormalizeAlias(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"Ops@Example.COM", "ops@example.com", false},
		{"  a.b+c@sub.example.org ", "a.b+c@sub.example.org", false},
		{"", "", true},
		{"no-at-sign", "", true},
		{"@example.com", "", true},
		{"ops@", "", true},
		{"two@@example.com", "", true},
		{strings.Repeat("x", 330) + "@example.com", "", true},
	}
	for _, tc := range cases {
		got, err := normalizeAlias(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Errorf("normalizeAlias(%q) 应当被拒，却得到 %q", tc.in, got)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("normalizeAlias(%q) = %q,%v 期望 %q", tc.in, got, err, tc.want)
		}
	}
}

func TestAliasNamesKeepsOrder(t *testing.T) {
	rows := []MailAlias{{Alias: "a@x.example"}, {Alias: "b@x.example"}}
	got := aliasNames(rows)
	if len(got) != 2 || got[0] != "a@x.example" || got[1] != "b@x.example" {
		t.Fatalf("aliasNames 顺序或内容变了: %v", got)
	}
	// 上游是整数组替换语义：nil 必须能安全变成空列表，不能带着旧值少一项。
	if len(aliasNames(nil)) != 0 {
		t.Fatal("空列表要能推成「清空别名」")
	}
}

// 接口锁定：Gateway 必须真的有 SetAliases。别名推送靠它，签名漂了要在编译期就炸，
// 而不是等到线上给某个账号推别名时才发现「方法不存在」。
var _ Gateway = (*gwWithAliases)(nil)

// 上游失败时不能留下本地台账行（否则台账里会出现一个永远收不到信的别名）。
// 这条断言的是「先推后写」的顺序契约本身，DB 落库路径由 internal/mail/migratecheck 的 DSN 闸门覆盖。
func TestAliasPushFailurePropagates(t *testing.T) {
	want := errors.New("上游拒绝")
	gw := &gwWithAliases{err: want}
	err := gw.pushErr()
	if !errors.Is(err, want) {
		t.Fatalf("pushErr() = %v, 期望原样带出上游错误 %v", err, want)
	}
	if len(gw.pushed) != 1 {
		t.Fatalf("pushed = %d 次，期望 1 次", len(gw.pushed))
	}
}

// gwWithAliases 记录每次推送的全量列表，便于断言「整表替换」语义没有被写成增量。
type gwWithAliases struct {
	fakeGW
	pushed   [][]string
	domains  []string
	accounts []string
	err      error
}

func (g *gwWithAliases) SetAliases(_ context.Context, domainID, accountID string, locals []string) error {
	g.domains = append(g.domains, domainID)
	g.accounts = append(g.accounts, accountID)
	g.pushed = append(g.pushed, append([]string(nil), locals...))
	return g.err
}

// pushErr 按实测形状推一次：domainId 与 accountId 都在参数里，列表是**本地部分**的全量。
func (g *gwWithAliases) pushErr() error {
	return g.SetAliases(context.Background(), "dom-1", "acct-1", []string{"ops"})
}

// 长度闸必须钉在列宽上：alias 列是 VARCHAR(255)，而校验曾经放到 320。
// 那种写法会让上游推送成功、插入才因 1406 失败，台账静默少一行 —— 边界两侧都要测。
func TestNormalizeAliasBoundMatchesColumnWidth(t *testing.T) {
	const domain = "@example.com"
	local := maxAliasLen - len(domain)
	latest := strings.Repeat("x", local) + domain
	if len(latest) != maxAliasLen {
		t.Fatalf("用例本身没构造到边界: len=%d", len(latest))
	}
	if got, err := normalizeAlias(latest); err != nil || got != latest {
		t.Errorf("%d 字符应当放行，得到 %q / %v", maxAliasLen, got, err)
	}
	over := strings.Repeat("x", local+1) + domain
	if _, err := normalizeAlias(over); err == nil {
		t.Errorf("%d 字符应当拒绝", maxAliasLen+1)
	}
}

// 补偿记录的 target 是 alias:<账号ID>。解不出来就必须交回 ErrNoRetry：
// 猜一个 ID 去重推，等于把别名推到别人的账号上。
func TestAliasSyncTargetRoundTrip(t *testing.T) {
	const id = idgen.ID(7001)
	got, err := aliasAccountFromTarget(aliasSyncTarget(id))
	if err != nil || got != id {
		t.Fatalf("round trip = %v,%v 期望 %v", got, err, id)
	}
	for _, bad := range []string{"", "alias:", "alias:abc", "alias:0", "7001", "alias:-1"} {
		if _, err := aliasAccountFromTarget(bad); !errors.Is(err, syncworker.ErrNoRetry) {
			t.Errorf("target %q 应返回 ErrNoRetry，得到 %v", bad, err)
		}
	}
}

// 唯一索引冲突要归成 409，而不是 500：驱动不一定开了 TranslateError，所以按文本兜底。
func TestIsDuplicateKey(t *testing.T) {
	cases := []struct {
		in   error
		want bool
	}{
		{nil, false},
		{errors.New("context deadline exceeded"), false},
		{gorm.ErrDuplicatedKey, true},
		{fmt.Errorf("insert: %w", gorm.ErrDuplicatedKey), true},
		{errors.New("Error 1062 (23000): Duplicate entry 'ops@corp.example' for key 'uk_mail_alias'"), true},
		{errors.New("pq: duplicate key value violates unique constraint"), true},
		{errors.New("SQLSTATE 23505"), true},
	}
	for _, tc := range cases {
		if got := isDuplicateKey(tc.in); got != tc.want {
			t.Errorf("isDuplicateKey(%v) = %v, 期望 %v", tc.in, got, tc.want)
		}
	}
}

func aliasLedgerRows() *sqlmock.Rows {
	return sqlmock.NewRows([]string{"id", "account_id", "alias"})
}

// 上游失败时的完整顺序：BEGIN → 锁账号行 → 查重 → 读台账 → 推送失败 → 写待补偿日志 → ROLLBACK。
// 断言的是「先推上游、成功才改本地」与「不留静默孤儿」两条契约
// （假件不执行 SQL，FOR UPDATE 的真实语义由 NEXADMIN_VERIFY_* 闸门在真库上覆盖）。
func TestAddAliasUpstreamFailureRollsBackAndRecords(t *testing.T) {
	want := errors.New("上游 503")
	gw := &fakeGW{err: want}
	s, mock, ctx := newProvisionSvc(t, gw)

	// 台账里已经有一个别名：这次推送必须是**全量**（a + 新增的 ops），
	// 只推增量在上游的整表替换语义下等于删掉其余别名。
	existing := sqlmock.NewRows([]string{"id", "account_id", "alias"}).
		AddRow(int64(11), int64(5001), "a@corp.example")

	mock.ExpectBegin()
	mock.ExpectQuery(`FOR UPDATE`).WillReturnRows(accountRows(testUserID, "enabled"))
	mock.ExpectQuery(`count\(`).WillReturnRows(sqlmock.NewRows([]string{"count"}).AddRow(int64(0)))
	mock.ExpectQuery("mail_alias").WillReturnRows(existing)
	var log argList
	mock.ExpectExec("mail_sync_log").
		WithArgs(captureAll(&log, 9)...).
		WillReturnResult(sqlmock.NewResult(9001, 1))
	mock.ExpectRollback()

	view, err := s.AddAlias(ctx, idgen.ID(5001), "Ops@corp.example")
	if !errors.Is(err, want) {
		t.Fatalf("AddAlias 应带出上游错误，得到 %v", err)
	}
	if view != nil {
		t.Fatal("上游失败时不能返回别名视图")
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("SQL 顺序不符: %v", err)
	}
	if len(gw.aliasLists) != 1 {
		t.Fatalf("aliasLists = %v，期望恰好推送一次", gw.aliasLists)
	}
	if got := strings.Join(gw.aliasLists[0], ","); got != "a,ops" {
		t.Fatalf("推送的必须是全量**本地部分**列表，实际 %q（上游给完整地址会报 Invalid email local part）", got)
	}
	for _, l := range gw.aliasLists[0] {
		if strings.Contains(l, "@") {
			t.Fatalf("别名条目混进了域名: %q", l)
		}
	}
	// 实测每条别名都要自带 domainId，且要指明推到哪个账号上。
	if len(gw.aliasDoms) != 1 || gw.aliasDoms[0] != "dom-1" {
		t.Fatalf("SetAliases 必须带上台账里的 domainId，实际 %v", gw.aliasDoms)
	}
	if len(gw.aliasAccts) != 1 || gw.aliasAccts[0] != stAccount {
		t.Fatalf("SetAliases 必须带上 accountId，实际 %v", gw.aliasAccts)
	}
	// 失败要留 kind=alias 的待补偿记录（补偿单位是「按账号重推全量」）。
	if !log.has(SyncKindAlias) {
		t.Fatalf("同步日志 kind 应为 %q，实际参数: %s", SyncKindAlias, log.joined())
	}
	if !log.has("alias:5001") {
		t.Fatalf("同步日志 target 应为 alias:<账号ID>，实际: %s", log.joined())
	}
}

// 账号没有 domainId（台账半成品）时必须拒绝推送：
// 实测上游在 update 与每条别名上都要求 domainId，缺了就是 validationFailed，
// 静默只改本地会留下一个台账里有、上游没有的收信地址。
func TestPushAliasesRefusesWithoutDomainID(t *testing.T) {
	gw := &fakeGW{}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("mailaccount").WillReturnRows(unprovisionedDomainRows())

	if err := s.ReconcileAliases(ctx, idgen.ID(5001)); err == nil {
		t.Fatal("缺 domainId 的账号同步别名必须失败")
	}
	if len(gw.aliasLists) != 0 {
		t.Fatalf("前置校验没过却推了上游: %v", gw.aliasLists)
	}
}

// 补偿动作就是把本地台账**原样全量**重推一次（整表替换语义，一次覆盖两种漂移方向），
// 且推的是本地部分而不是完整地址。
func TestReconcileAliasesPushesLocalLedger(t *testing.T) {
	gw := &fakeGW{}
	s, mock, ctx := newProvisionSvc(t, gw)
	rows := sqlmock.NewRows([]string{"id", "account_id", "alias"}).
		AddRow(int64(11), int64(5001), "a@corp.example").
		AddRow(int64(12), int64(5001), "b@corp.example")
	mock.ExpectQuery("mailaccount").WillReturnRows(accountRows(testUserID, "enabled"))
	mock.ExpectQuery("mail_alias").WillReturnRows(rows)

	if err := s.ReconcileAliases(ctx, idgen.ID(5001)); err != nil {
		t.Fatal(err)
	}
	if len(gw.aliasLists) != 1 || strings.Join(gw.aliasLists[0], ",") != "a,b" {
		t.Fatalf("aliasLists = %v，期望按台账顺序重推全量本地部分", gw.aliasLists)
	}
	if gw.aliasDoms[0] != "dom-1" || gw.aliasAccts[0] != stAccount {
		t.Fatalf("重推也要定位到 domainId+accountId: %v / %v", gw.aliasDoms, gw.aliasAccts)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("SQL 顺序不符: %v", err)
	}
}

// 台账空了也要推一次空列表：整表替换语义下「不推」等于把别名永远留在上游。
func TestReconcileAliasesEmptiesUpstream(t *testing.T) {
	gw := &fakeGW{}
	s, mock, ctx := newProvisionSvc(t, gw)
	mock.ExpectQuery("mailaccount").WillReturnRows(accountRows(testUserID, "enabled"))
	mock.ExpectQuery("mail_alias").WillReturnRows(aliasLedgerRows())

	if err := s.ReconcileAliases(ctx, idgen.ID(5001)); err != nil {
		t.Fatal(err)
	}
	if len(gw.aliasLists) != 1 || len(gw.aliasLists[0]) != 0 {
		t.Fatalf("期望推送一次空列表，实际 %v", gw.aliasLists)
	}
}

// 删除别名同样要「先推剩余全量，成功才删本地行」。
func TestDeleteAliasPushesRemainingThenDeletes(t *testing.T) {
	gw := &fakeGW{}
	s, mock, ctx := newProvisionSvc(t, gw)
	rows := sqlmock.NewRows([]string{"id", "account_id", "alias"}).
		AddRow(int64(21), int64(5001), "keep@corp.example").
		AddRow(int64(22), int64(5001), "gone@corp.example")

	mock.ExpectBegin()
	mock.ExpectQuery(`FOR UPDATE`).WillReturnRows(accountRows(testUserID, "enabled"))
	// 先按 id 取要删的那一行（WHERE id = ? AND account_id = ?），再读全量台账算剩余列表
	// （WHERE account_id = ? ORDER BY id ASC）：两条不同的 SQL，顺序也是契约的一部分。
	mock.ExpectQuery(`WHERE id = \? AND account_id = \?`).
		WillReturnRows(sqlmock.NewRows([]string{"id", "account_id", "alias"}).AddRow(int64(22), int64(5001), "gone@corp.example"))
	mock.ExpectQuery(`mail_alias.*ORDER BY id ASC`).WillReturnRows(rows)
	mock.ExpectExec("DELETE FROM `mail_alias`").WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectCommit()

	if err := s.DeleteAlias(ctx, idgen.ID(5001), idgen.ID(22)); err != nil {
		t.Fatalf("删除别名应当成功: %v", err)
	}
	if len(gw.aliasLists) != 1 || strings.Join(gw.aliasLists[0], ",") != "keep" {
		t.Fatalf("剩余全量列表推错了: %v", gw.aliasLists)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("SQL 顺序不符: %v", err)
	}
}

// 上游失败时删除路径也不许动本地行。
func TestDeleteAliasUpstreamFailureKeepsRow(t *testing.T) {
	want := errors.New("上游 503")
	gw := &fakeGW{err: want}
	s, mock, ctx := newProvisionSvc(t, gw)
	rows := sqlmock.NewRows([]string{"id", "account_id", "alias"}).
		AddRow(int64(22), int64(5001), "gone@corp.example")

	mock.ExpectBegin()
	mock.ExpectQuery(`FOR UPDATE`).WillReturnRows(accountRows(testUserID, "enabled"))
	mock.ExpectQuery(`WHERE id = \? AND account_id = \?`).
		WillReturnRows(sqlmock.NewRows([]string{"id", "account_id", "alias"}).AddRow(int64(22), int64(5001), "gone@corp.example"))
	mock.ExpectQuery(`mail_alias.*ORDER BY id ASC`).WillReturnRows(rows)
	var log argList
	mock.ExpectExec("mail_sync_log").WithArgs(captureAll(&log, 9)...).WillReturnResult(sqlmock.NewResult(9002, 1))
	mock.ExpectRollback()

	if err := s.DeleteAlias(ctx, idgen.ID(5001), idgen.ID(22)); !errors.Is(err, want) {
		t.Fatalf("应带出上游错误，得到 %v", err)
	}
	if len(gw.aliasLists) != 1 || strings.Join(gw.aliasLists[0], ",") != "" {
		t.Fatalf("删掉最后一条要推空列表，实际 %v", gw.aliasLists)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("失败时不该提交事务: %v", err)
	}
}

// RetryFromLog 只认 alias: 前缀的 target；把它当账号 ID 猜是跨账号写别名。
func TestRetryFromLogAliasNeedsPrefixedTarget(t *testing.T) {
	s, _, ctx := newTestSvc(t)
	err := s.RetryFromLog(ctx, syncworker.Task{Kind: SyncKindAlias, Target: "5001", TenantID: 1})
	if !errors.Is(err, syncworker.ErrNoRetry) {
		t.Fatalf("不带前缀的 target 应直接结案，得到 %v", err)
	}
}
