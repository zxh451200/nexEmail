package mailaccount

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
)

// recipients_test 钉住收件人补全的三件事：
//	① 只有「已启用且已开通」的行才会被列出去（停用/没凭据的人不该出现在同事的补全框里）；
//	② 搜索词里的 LIKE 通配符必须被丢掉 —— 否则在补全框里输入一个 % 就等于列出全租户地址；
//	③ 返回的是白名单：只有地址与显示名，没有 id、没有密文列。
//
// 注意 sqlmock 只按正则匹配语句、**从不执行 SQL**，所以②这里只能证明「参数按洗过的形状传下去了」，
// 真正的匹配行为在真库闸门里跑（见 live_test.go 的 TestLiveRecipientsMatchKeyword）。

// row 的一条：地址、显示名、status、cred_cipher（空串 = 未开通）。
type recipientRow [4]string

func recipientRows(items ...recipientRow) *sqlmock.Rows {
	r := sqlmock.NewRows([]string{
		"id", "tenant_id", "email", "display_name", "user_id", "status", "quota_mb",
		"cred_cipher", "stalwart_account_id", "stalwart_principal_id", "stalwart_domain_id",
		"created_at", "updated_at",
	})
	for i, it := range items {
		r.AddRow(int64(7100+i), int64(1), it[0], it[1], int64(100+i), it[2], 500,
			it[3], "acct-"+it[0], "", "dom-1", time.Now(), time.Now())
	}
	return r
}

func TestRecipientsOnlyListsUsableMailboxes(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	mock.ExpectQuery("FROM `mailaccount`").
		WillReturnRows(recipientRows(
			recipientRow{"ok@corp.example", "李晓玲", StatusEnabled, testCiphertext},
			recipientRow{"off@corp.example", "已停用的", StatusDisabled, testCiphertext}, // 已停用
			recipientRow{"bare@corp.example", "没凭据的", StatusEnabled, ""},             // 有账号 id 却没凭据
			recipientRow{"noname@corp.example", "", StatusEnabled, testCiphertext},   // 合法：可以不填显示名
		))

	got, err := s.Recipients(ctx, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	var emails []string
	for _, r := range got {
		emails = append(emails, r.Email)
	}
	if strings.Join(emails, ",") != "ok@corp.example,noname@corp.example" {
		t.Fatalf("只该列出已启用且已开通的邮箱，实际 %v", emails)
	}
	if got[0].DisplayName != "李晓玲" {
		t.Errorf("displayName 没带出来: %+v", got[0])
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

func TestRecipientsLimitIsEnforced(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	many := make([]recipientRow, 0, 6)
	for i := 0; i < 6; i++ {
		many = append(many, recipientRow{string(rune('a'+i)) + "@corp.example", "同事", StatusEnabled, testCiphertext})
	}
	mock.ExpectQuery("FROM `mailaccount`").WillReturnRows(recipientRows(many...))

	got, err := s.Recipients(ctx, "", 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("limit=2 却返回 %d 条", len(got))
	}
}

// 关键词必须洗成没有 LIKE 通配符的形状再进参数：这是「输入 % 就导出全租户」的封堵点。
func TestRecipientsStripsLikeWildcardsFromKeyword(t *testing.T) {
	setupSecret(t)
	s, mock, ctx := newTestSvc(t)
	// 两个 OR 分支各吃一个 %…%，第三个参数是 LIMIT 的占位符。
	mock.ExpectQuery("LOWER\\(email\\) LIKE").
		WithArgs("%li-corp%", "%li-corp%", recipientScanRows).
		WillReturnRows(recipientRows(recipientRow{"li-corp@x.test", "陈", StatusEnabled, testCiphertext}))

	got, err := s.Recipients(ctx, ` Li-c%orp_ `, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("期望抓到 1 条，实际 %d", len(got))
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// 返回形状是白名单：结构体本身就只有这两个字段，多一列（密文、用户 id）都编译不过。
func TestRecipientShapeIsWhitelist(t *testing.T) {
	b, err := json.Marshal(Recipient{Email: "a@x.test", DisplayName: "张三"})
	if err != nil {
		t.Fatal(err)
	}
	blob := string(b)
	for _, banned := range []string{"cred", "cipher", "enc:v1", "userId", "user_id", "quota", "id"} {
		if strings.Contains(strings.ToLower(blob), strings.ToLower(banned)) {
			t.Errorf("收件人目录项里出现了 %q: %s", banned, blob)
		}
	}
}

func TestLikeKeywordShape(t *testing.T) {
	cases := map[string]string{
		"  ZHANG@Corp.Example ": "zhang@corp.example",
		"100%":                  "100",
		"a_b":                   "ab",
		"":                      "",
		"   ":                   "",
		`%_\%`:                  "",
		`li\%li`:                "lili",
	}
	for in, want := range cases {
		if got := likeKeyword(in); got != want {
			t.Errorf("likeKeyword(%q) = %q, 期望 %q", in, got, want)
		}
	}
	// 通配符与转义符一个都不许留下：留下任何一个都等于把「精确补全」变成「模糊导出」。
	if strings.ContainsAny(likeKeyword("a%b_c\\d"), `%_\`) {
		t.Error("LIKE 通配符/转义符没被清干净")
	}
}
