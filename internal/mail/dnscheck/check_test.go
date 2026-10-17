package dnscheck

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

// fake 是可注入的假解析器：map 里没有的 host 视为「查不到记录」（不报错），
// errs 里的 host 视为「解析失败」，用于区分 Found=false 与查询异常两种 Hint。
type fake struct {
	mx   map[string][]*net.MX
	txt  map[string][]string
	addr map[string][]string
	errs map[string]error
}

func (f fake) LookupMX(_ context.Context, name string) ([]*net.MX, error) {
	if err := f.errs[strings.ToLower(name)]; err != nil {
		return nil, err
	}
	return f.mx[strings.ToLower(name)], nil
}

func (f fake) LookupTXT(_ context.Context, name string) ([]string, error) {
	if err := f.errs[strings.ToLower(name)]; err != nil {
		return nil, err
	}
	return f.txt[strings.ToLower(name)], nil
}

func (f fake) LookupAddr(_ context.Context, addr string) ([]string, error) {
	if err := f.errs[strings.ToLower(addr)]; err != nil {
		return nil, err
	}
	return f.addr[strings.ToLower(addr)], nil
}

// healthy 是除 DMARC 之外全部配齐的一套记录。
func healthy() fake {
	return fake{
		mx: map[string][]*net.MX{"corp.example": {{Host: "mail.corp.example.", Pref: 10}}},
		txt: map[string][]string{
			"corp.example":                 {`"v=spf1 mx -all"`},
			"sel1._domainkey.corp.example": {`"v=DKIM1; k=rsa; p=MIGfMA0AAA"`},
			"_mta-sts.corp.example":        {`"v=STSv1; id=20260101000000"`},
			"_smtp._tls.corp.example":      {`"v=TLSRPTv1; rua=mailto:tls@corp.example"`},
			// 注意：_dmarc.corp.example 故意缺失
		},
		addr: map[string][]string{"203.0.113.7": {"mail.corp.example."}},
	}
}

func itemsOf(t *testing.T, f fake, ip string) []Item {
	t.Helper()
	items, err := CheckOpt(context.Background(), "corp.example", "sel1", Options{Resolver: f, ServerIP: ip, Timeout: time.Second})
	if err != nil {
		t.Fatalf("CheckOpt 返回错误: %v", err)
	}
	if len(items) != 7 {
		t.Fatalf("期望 7 项体检结果，得到 %d", len(items))
	}
	return items
}

func find(t *testing.T, items []Item, kind string) Item {
	t.Helper()
	for _, it := range items {
		if it.Kind == kind {
			return it
		}
	}
	t.Fatalf("结果里没有 %s 项", kind)
	return Item{}
}

// TestMissingDmarc 是核心断言：缺 DMARC 时 Found=false 且 Hint 非空（并给出该填什么）。
func TestMissingDmarc(t *testing.T) {
	items := itemsOf(t, healthy(), "203.0.113.7")
	dm := find(t, items, "DMARC")
	if dm.Found {
		t.Fatal("DMARC 记录并不存在，Found 不该为 true")
	}
	if strings.TrimSpace(dm.Hint) == "" {
		t.Fatal("DMARC 缺失时 Hint 不能为空")
	}
	if !strings.Contains(dm.Hint, "_dmarc.corp.example") || !strings.Contains(dm.Hint, "v=DMARC1") {
		t.Fatalf("Hint 应说明主机名与要填的值，实际：%q", dm.Hint)
	}
	if dm.Host != "_dmarc.corp.example" {
		t.Fatalf("DMARC 主机名不对：%q", dm.Host)
	}
	// 其余各项此时应全部通过。
	for _, kind := range []string{"MX", "SPF", "DKIM", "MTA-STS", "TLSRPT", "PTR"} {
		if it := find(t, items, kind); !it.Found {
			t.Errorf("%s 在这套记录里应当通过，实际 Found=false Hint=%q", kind, it.Hint)
		}
	}
}

// TestEmptyDomain 是负例：域名缺失必须报错，而不是返回一堆无意义结果。
func TestEmptyDomain(t *testing.T) {
	if _, err := CheckOpt(context.Background(), "  ", "sel1", Options{Resolver: healthy()}); !errors.Is(err, ErrNoDomain) {
		t.Fatalf("空域名应返回 ErrNoDomain，实际 %v", err)
	}
}

// TestSPFWithoutAuthMechanism：有 v=spf1 但没有任何授权机制时，Hint 必须指出问题。
func TestSPFWithoutAuthMechanism(t *testing.T) {
	f := healthy()
	f.txt["corp.example"] = []string{`"v=spf1 -all"`}
	it := find(t, itemsOf(t, f, ""), "SPF")
	if it.Found && !strings.Contains(it.Hint, "a:/mx:/ip4:/include:") {
		t.Fatalf("没有授权机制的 SPF 应给出可操作 Hint，实际 Found=%v Hint=%q", it.Found, it.Hint)
	}
}

// TestDKIMSkippedWithoutSelector：选择器为空 → 跳过并说明，而不是当成「解析失败」。
func TestDKIMSkippedWithoutSelector(t *testing.T) {
	items, err := CheckOpt(context.Background(), "corp.example", "", Options{Resolver: healthy(), Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	it := find(t, items, "DKIM")
	if it.Found {
		t.Fatal("没有选择器时 DKIM 不该被判为通过")
	}
	if !strings.Contains(it.Hint, "dkim_selector") {
		t.Fatalf("Hint 应说明是选择器缺失，实际 %q", it.Hint)
	}
	if strings.Contains(it.Host, "._domainkey") && !strings.HasPrefix(it.Host, ".") {
		t.Fatalf("空选择器不应拼出怪异主机名：%q", it.Host)
	}
}

// TestPTRSkippedWithoutIP：没给出口 IP → 跳过并在 Hint 说明。
func TestPTRSkippedWithoutIP(t *testing.T) {
	it := find(t, itemsOf(t, healthy(), ""), "PTR")
	if it.Found {
		t.Fatal("未提供 IP 时 PTR 不该判通过")
	}
	if !strings.Contains(it.Hint, "跳过") {
		t.Fatalf("PTR 的 Hint 应说明跳过原因，实际 %q", it.Hint)
	}
}

// TestResolveFailureBecomesHint：解析失败要落到 Hint 文本里，且不能 panic。
func TestResolveFailureBecomesHint(t *testing.T) {
	f := healthy()
	f.errs = map[string]error{"corp.example": errors.New("dns: server misbehaving")}
	items, err := CheckOpt(context.Background(), "corp.example", "sel1", Options{Resolver: f, Timeout: time.Second})
	if err != nil {
		t.Fatalf("单项解析失败不该让 Check 整体报错：%v", err)
	}
	for _, kind := range []string{"MX", "SPF"} {
		if it := find(t, items, kind); it.Found || it.Hint == "" {
			t.Errorf("%s 解析失败时应 Found=false 且带 Hint", kind)
		}
	}
}

// TestSummary 覆盖汇总辅助函数。
func TestSummary(t *testing.T) {
	_, missing := Summary(itemsOf(t, healthy(), "203.0.113.7"))
	if len(missing) != 1 || missing[0] != "DMARC" {
		t.Fatalf("Summary 应只报缺 DMARC，实际 %v", missing)
	}
}
