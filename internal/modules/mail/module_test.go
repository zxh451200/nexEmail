package mail

import (
	"context"
	"errors"
	"testing"

	"nexemail/internal/modules/mailaccount"
	"nexemail/pkg/idgen"
)

// fakeAccounts 只实现数据面需要的两个方法，不碰数据库。
type fakeAccounts struct {
	rows    []mailaccount.View
	credErr error
	seen    []string
}

func (f *fakeAccounts) CredentialFor(_ context.Context, userID int64, accountID string) (string, error) {
	f.seen = append(f.seen, accountID)
	if userID != 7 || f.credErr != nil {
		return "", f.credErr
	}
	for _, a := range f.rows {
		if a.StalwartAccountId == accountID {
			return "cred", nil
		}
	}
	return "", errors.New("不属于该用户")
}

func (f *fakeAccounts) AccountsForUser(context.Context, int64) ([]mailaccount.View, error) {
	return f.rows, nil
}

func (f *fakeAccounts) Recipients(context.Context, string, int) ([]mailaccount.Recipient, error) {
	return []mailaccount.Recipient{{Email: "peer@corp.test", DisplayName: "同事"}}, nil
}

func view(id int64, stalwartID string, provisioned bool) mailaccount.View {
	return mailaccount.View{ID: idgen.ID(id), StalwartAccountId: stalwartID, Provisioned: provisioned}
}

// 一期没有账号切换器：进邮箱时取第一个「已开通」的账号，跳过没开通的行。
// 判据必须是 View.Provisioned（= 有账号 id **且**有凭据列），不能只看 StalwartAccountId：
// 实测凭据是开通那一步才写进台账的，只看 id 会挑出一把凭据都没有的行，session 直接 403。
func TestPickerSkipsUnprovisioned(t *testing.T) {
	p := picker{&fakeAccounts{rows: []mailaccount.View{
		view(1, "", false),       // 建了行但还没在邮件服务上开通
		view(2, "", false),       // 同上（倒序列表里更靠后）
		view(3, "prin-3", false), // 有账号 id 却没有凭据：这种行不能选
		view(4, "prin-4", true),
	}}}
	got, err := p.FirstAccountFor(context.Background(), 7)
	if err != nil {
		t.Fatal(err)
	}
	if got != "prin-4" {
		t.Fatalf("FirstAccountFor = %q, 期望第一个真正可用的 prin-4", got)
	}
}

// 一个邮箱都没有时不能返回空串放行 —— 那会让 handler 拿空 accountId 去查凭据。
func TestPickerNoMailbox(t *testing.T) {
	p := picker{&fakeAccounts{rows: []mailaccount.View{view(1, "", false)}}}
	if _, err := p.FirstAccountFor(context.Background(), 7); !errors.Is(err, ErrNoMailbox) {
		t.Fatalf("err = %v, 期望 ErrNoMailbox", err)
	}

	// 查询本身失败时要把错误带出去，不能假装「没有邮箱」以外的结论。
	boom := errors.New("db down")
	p2 := picker{&failingAccounts{err: boom}}
	if _, err := p2.FirstAccountFor(context.Background(), 7); !errors.Is(err, boom) {
		t.Fatalf("err = %v, 期望原样带出 %v", err, boom)
	}
}

type failingAccounts struct{ err error }

func (f *failingAccounts) CredentialFor(context.Context, int64, string) (string, error) {
	return "", f.err
}
func (f *failingAccounts) AccountsForUser(context.Context, int64) ([]mailaccount.View, error) {
	return nil, f.err
}
func (f *failingAccounts) Recipients(context.Context, string, int) ([]mailaccount.Recipient, error) {
	return nil, f.err
}

// 配置缺失时的兜底：URL 为空 → 代理自己报未配置；其余取安全默认值。
func TestConfigFallbacks(t *testing.T) {
	if got := urlOf(nil); got != "" {
		t.Errorf("urlOf(nil) = %q, 期望空串", got)
	}
	if got := timeoutOf(nil); got <= 0 {
		t.Errorf("timeoutOf(nil) = %v, 期望正数默认值", got)
	}
	if got := maxBlobOf(nil); got != 25<<20 {
		t.Errorf("maxBlobOf(nil) = %d, 期望 25MB", got)
	}
	if fn := blockedOf(nil); fn != nil {
		t.Error("blockedOf(nil) 应为 nil，表示不拦（而不是拦一切）")
	}
}
