package maildomain

// DKIM selector 的自动解析：实测 Stalwart 的 x:Domain/get 会返回 dnsZoneFile，
// 里面就是这个域真正在用的记录（含两个 selector）。以前只能让管理员去 WebAdmin 手抄，
// 抄错就是一条「DKIM 未通过」的假警报。这里钉住解析规则与优先级。

import (
	"context"
	"errors"
	"testing"

	"go.uber.org/zap"
)

// 真实回读内容（本地 0.16.26，2026-10-17）：ed25519 在前、rsa 在后，
// 所以「取第一个」会拿到 ed25519 —— 而检查工具与老客户端默认看 RSA。
const realZone = `v1-ed25519-20261017._domainkey.spike.test. IN TXT "v=DKIM1; k=ed25519; h=sha256; p=YsnquebZDmOX6a4xdmS40UBnHXpGK57kd9Eg8w4f5IQ="
v1-rsa-20261017._domainkey.spike.test. IN TXT (
    "v=DKIM1; k=rsa; h=sha256; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA9DjSwUtR47IpTGIia7F6Y9LRMkWnm2Tf"
)
spike.test. IN TXT "v=spf1 mx -all"
spike.test. IN MX 10 mail.local.test.
_dmarc.spike.test. IN TXT "v=DMARC1; p=reject; rua=mailto:postmaster@spike.test"`

const edOnlyZone = `v1-ed25519-20261018._domainkey.local.test. IN TXT "v=DKIM1; k=ed25519; p=abc="
local.test. IN TXT "v=spf1 mx -all"`

func TestDkimSelectorFromZone(t *testing.T) {
	cases := []struct {
		name string
		zone string
		want string
	}{
		{"真实回读：ed25519 在前也要取 rsa", realZone, "v1-rsa-20261017"},
		{"只有 ed25519 就退到它", edOnlyZone, "v1-ed25519-20261018"},
		{"没有 DKIM 记录", "local.test. IN MX 10 mail.local.test.", ""},
		{"空串", "", ""},
		{"selector 不在行首不算", "IN TXT v1-rsa-20261017._domainkey.local.test", ""},
		{"裸域名行不误伤", "_domainkey.local.test. IN TXT \"v=DKIM1\"", ""},
	}
	for _, tc := range cases {
		if got := dkimSelectorFromZone(tc.zone); got != tc.want {
			t.Errorf("%s: dkimSelectorFromZone = %q, 期望 %q", tc.name, got, tc.want)
		}
	}
}

type fakeZone struct {
	got  []string
	text string
	err  error
}

func (f *fakeZone) DomainDNSRecords(_ context.Context, domain string) (string, error) {
	f.got = append(f.got, domain)
	return f.text, f.err
}

func newZoneSvc(z ZoneRecords) *Service {
	return &Service{log: zap.NewNop(), zone: z}
}

// 人工填写优先：管理员显式填了 selector，就不该被上游的值覆盖。
func TestResolveSelectorManualWinsAndAsksNobody(t *testing.T) {
	z := &fakeZone{text: realZone}
	if got := newZoneSvc(z).resolveSelector(context.Background(), "spike.test", "  sel-2024  "); got != "sel-2024" {
		t.Fatalf("人工填写必须原样生效（并去空格），实际 %q", got)
	}
	if len(z.got) != 0 {
		t.Fatalf("填了就不该问上游，实际问了 %v", z.got)
	}
}

func TestResolveSelectorFromZone(t *testing.T) {
	z := &fakeZone{text: realZone}
	if got := newZoneSvc(z).resolveSelector(context.Background(), "spike.test", ""); got != "v1-rsa-20261017" {
		t.Fatalf("应当解析出 rsa selector，实际 %q", got)
	}
	if len(z.got) != 1 || z.got[0] != "spike.test" {
		t.Fatalf("应当按域名问上游一次，实际 %v", z.got)
	}
}

// 没配管理面 / 上游报错 / 记录里没有 DKIM：一律退回空串，让 dnscheck 按 default 查，
// 绝不自己编一个 selector 出来（编出来的「未通过」是假警报）。
func TestResolveSelectorDegradation(t *testing.T) {
	if got := newZoneSvc(nil).resolveSelector(context.Background(), "spike.test", ""); got != "" {
		t.Errorf("未注入上游时应返回空串，实际 %q", got)
	}
	errZone := &fakeZone{err: errors.New("上游 404")}
	if got := newZoneSvc(errZone).resolveSelector(context.Background(), "spike.test", ""); got != "" {
		t.Errorf("上游失败时应返回空串，实际 %q", got)
	}
	noDKIM := &fakeZone{text: "local.test. IN TXT \"v=spf1 -all\""}
	if got := newZoneSvc(noDKIM).resolveSelector(context.Background(), "local.test", ""); got != "" {
		t.Errorf("没有 DKIM 记录时应返回空串，实际 %q", got)
	}
}
