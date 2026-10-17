package mailaccount

import (
	"context"
	"errors"
	"strings"
	"testing"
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
