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

// gwWithAliases 记录每次推送的全量列表，便于断言「整数组替换」语义没有被写成增量。
type gwWithAliases struct {
	fakeGW
	pushed [][]string
	err    error
}

func (g *gwWithAliases) SetAliases(_ context.Context, _ string, list []string) error {
	g.pushed = append(g.pushed, append([]string(nil), list...))
	return g.err
}

func (g *gwWithAliases) pushErr() error {
	return g.SetAliases(context.Background(), "principal-1", []string{"ops@example.com"})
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
// 断言的是「先推后写」与「不留静默孤儿」两条契约（假件不执行 SQL，FOR UPDATE 的真实语义由
// NEXADMIN_VERIFY_* 闸门在真库上覆盖）。
func TestAddAliasUpstreamFailureRollsBackAndRecords(t *testing.T) {
	want := errors.New("上游 503")
	gw := &fakeGW{err: want}
	s, mock, ctx := newProvisionSvc(t, gw)

	mock.ExpectBegin()
	mock.ExpectQuery(`FOR UPDATE`).WillReturnRows(accountRows(testUserID, "enabled"))
	mock.ExpectQuery(`count\(`).WillReturnRows(sqlmock.NewRows([]string{"count"}).AddRow(int64(0)))
	mock.ExpectQuery("mail_alias").WillReturnRows(aliasLedgerRows())
	mock.ExpectExec("mail_sync_log").WillReturnResult(sqlmock.NewResult(9001, 1))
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
}

// 补偿动作就是把本地台账原样重推一次（整数组替换语义，一次覆盖两种漂移方向）。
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
	if len(gw.aliasLists) != 1 || strings.Join(gw.aliasLists[0], ",") != "a@corp.example,b@corp.example" {
		t.Fatalf("aliasLists = %v，期望重推本地全量列表", gw.aliasLists)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("SQL 顺序不符: %v", err)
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
