// Package dnscheck 对邮件域名做上线前的 DNS 体检：MX / SPF / DKIM / DMARC / MTA-STS / TLSRPT / PTR。
//
// 只做查询与可读的 Hint（缺哪条、该填什么值），不发送任何凭据、不打印任何凭据。
// resolver 可注入（Resolver 接口），便于测试里用假解析；默认走 net.DefaultResolver，
// 每一项都带独立超时，域名没配好时返回的是「Found=false + Hint」而不是错误。
package dnscheck

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sort"
	"strings"
	"time"
)

// DefaultTimeout 是单项查询的超时。
const DefaultTimeout = 5 * time.Second

// Item 是一条体检结果。
type Item struct {
	Kind    string   `json:"kind"`    // MX / SPF / DKIM / DMARC / MTA-STS / TLSRPT / PTR
	Host    string   `json:"host"`    // 要查询的主机名
	Expect  string   `json:"expect"`  // 期望的记录形状
	Found   bool     `json:"found"`   // 是否查到且基本合规
	Records []string `json:"records"` // 实际查到的记录（已排序去重）
	Hint    string   `json:"hint"`    // 缺哪条 / 该填什么值
}

// Resolver 是本包用到的解析能力子集（*net.Resolver 天然满足）。
type Resolver interface {
	LookupMX(ctx context.Context, name string) ([]*net.MX, error)
	LookupTXT(ctx context.Context, name string) ([]string, error)
	LookupAddr(ctx context.Context, addr string) ([]string, error)
}

// Options 是体检的可选参数。
type Options struct {
	// Resolver 为空时用 net.DefaultResolver。
	Resolver Resolver
	// ServerIP 是邮件网关的出口 IP，用于 PTR；留空则跳过 PTR 并在 Hint 里说明。
	ServerIP string
	// Timeout 是单项查询超时，<=0 用 DefaultTimeout。
	Timeout time.Duration
}

// ErrNoDomain 表示域名缺失（这属于调用方参数错误，不是体检结果）。
var ErrNoDomain = errors.New("dnscheck: 域名为空")

// Check 用默认解析器体检。dkimSelector 为空时 DKIM 项跳过并在 Hint 说明。
func Check(ctx context.Context, domain, dkimSelector string) ([]Item, error) {
	return CheckOpt(ctx, domain, dkimSelector, Options{})
}

// CheckWithIP 在 Check 之上补上出口 IP，用于同时校验 PTR。
func CheckWithIP(ctx context.Context, domain, dkimSelector, serverIP string) ([]Item, error) {
	return CheckOpt(ctx, domain, dkimSelector, Options{ServerIP: serverIP})
}

// CheckOpt 是完整入口（测试里注入假 resolver / 指定出口 IP）。
func CheckOpt(ctx context.Context, domain, dkimSelector string, opt Options) ([]Item, error) {
	return run(ctx, domain, dkimSelector, opt)
}

// run 是内部实现（Check / CheckWithIP / CheckOpt 都走这里）。
func run(ctx context.Context, domain, dkimSelector string, opt Options) ([]Item, error) {
	d := normalize(domain)
	if d == "" {
		return nil, ErrNoDomain
	}
	if ctx == nil {
		ctx = context.Background()
	}
	r := opt.Resolver
	if r == nil {
		r = net.DefaultResolver
	}
	to := opt.Timeout
	if to <= 0 {
		to = DefaultTimeout
	}

	items := []Item{
		mxItem(ctx, r, to, d),
		spfItem(ctx, r, to, d),
		dkimItem(ctx, r, to, d, dkimSelector),
		dmarcItem(ctx, r, to, d),
		mtaSTSItem(ctx, r, to, d),
		tlsRPTItem(ctx, r, to, d),
		ptrItem(ctx, r, to, d, opt.ServerIP),
	}
	return items, nil
}

func sub(ctx context.Context, to time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, to)
}

// ---- MX ----

func mxItem(ctx context.Context, r Resolver, to time.Duration, d string) Item {
	it := Item{Kind: "MX", Host: d, Expect: "至少一条 MX 记录，如 10 mail." + d}
	c, cancel := sub(ctx, to)
	defer cancel()
	mxs, err := r.LookupMX(c, d)
	if err != nil {
		it.Hint = "查询 MX 失败：" + errText(err) + "；请确认域名已托管且邮件服务的 MX 已添加"
		return it
	}
	recs := make([]string, 0, len(mxs))
	for _, m := range mxs {
		recs = append(recs, fmt.Sprintf("%d %s", m.Pref, strings.TrimSuffix(m.Host, ".")))
	}
	it.Records = sortUniq(recs)
	if len(mxs) == 0 {
		it.Hint = "缺少 MX 记录：添加 " + d + ". IN MX 10 mail." + d + "."
		return it
	}
	it.Found = true
	it.Hint = "MX 已就位（" + strings.Join(it.Records, ", ") + "）；确认 mail." + d + " 有对应 A/AAAA 记录"
	return it
}

// ---- SPF ----

func spfItem(ctx context.Context, r Resolver, to time.Duration, d string) Item {
	it := Item{Kind: "SPF", Host: d, Expect: "一条 TXT：v=spf1 …（含 a: / mx: / ip4: / include: 之一）"}
	c, cancel := sub(ctx, to)
	defer cancel()
	txts, err := r.LookupTXT(c, d)
	if err != nil {
		it.Hint = "查询 TXT 失败：" + errText(err) + "；请为 " + d + " 添加 SPF TXT 记录"
		return it
	}
	it.Records = sortUniq(txts)
	var spf []string
	for _, t := range txts {
		if strings.Contains(strings.ToLower(t), "v=spf1") {
			spf = append(spf, t)
		}
	}
	switch {
	case len(spf) == 0:
		it.Hint = "缺少 SPF：添加 TXT \"" + d + ". IN TXT \"v=spf1 mx -all\"\"\"（要放行第三方发信再补 include:_spf.<服务商>）"
		return it
	case len(spf) > 1:
		it.Found = true
		it.Hint = "有 " + fmt.Sprint(len(spf)) + " 条 v=spf1，收件方会判为无效：只保留一条，其余机制合并进去"
		return it
	}
	low := strings.ToLower(spf[0])
	if !strings.Contains(low, "a:") && !strings.Contains(low, "a ") && !strings.Contains(low, "mx") &&
		!strings.Contains(low, "ip4:") && !strings.Contains(low, "include:") {
		it.Found = true
		it.Hint = "SPF 存在但没有 a:/mx:/ip4:/include: 授权机制，等于不授权任何主机发信：至少加 mx 或 ip4:<网关 IP>/32"
		return it
	}
	if !strings.Contains(low, "-all") && !strings.Contains(low, "~all") {
		it.Found = true
		it.Hint = "SPF 可用，但结尾缺少 -all / ~all：建议显式收紧，减少伪造通过"
		return it
	}
	it.Found = true
	it.Hint = "SPF 合规：" + spf[0]
	return it
}

// ---- DKIM ----

func dkimItem(ctx context.Context, r Resolver, to time.Duration, d, selector string) Item {
	selector = strings.Trim(strings.ToLower(strings.TrimSpace(selector)), ".")
	host := selector + "._domainkey." + d
	it := Item{Kind: "DKIM", Host: host, Expect: "TXT：v=DKIM1; k=rsa; p=<公钥>"}
	if selector == "" {
		it.Hint = "未配置 dkim_selector，跳过 DKIM 检查：先在「邮箱域名」里填写选择器（Stalwart 默认可用 default）"
		return it
	}
	c, cancel := sub(ctx, to)
	defer cancel()
	txts, err := r.LookupTXT(c, host)
	if err != nil {
		it.Hint = "查询 " + host + " 失败：" + errText(err) + "；请在 DNS 添加 TXT " + host + " = \"v=DKIM1; k=rsa; p=…\"（公钥从 Stalwart 域配置里取）"
		return it
	}
	it.Records = sortUniq(txts)
	if len(txts) == 0 {
		it.Hint = "缺少 DKIM：添加 TXT " + host + " = \"v=DKIM1; k=rsa; p=<Stalwart 生成的公钥>\""
		return it
	}
	for _, t := range txts {
		if strings.Contains(strings.ToLower(t), "p=") {
			it.Found = true
			it.Hint = "DKIM 公钥已发布；确认选择器 " + selector + " 与 Stalwart 侧签名配置一致"
			return it
		}
	}
	it.Hint = "记录存在但没有 p= 公钥字段，签名器不会认可：检查 TXT 是否被截断（长公钥要分段加引号）"
	return it
}

// ---- DMARC ----

func dmarcItem(ctx context.Context, r Resolver, to time.Duration, d string) Item {
	host := "_dmarc." + d
	it := Item{Kind: "DMARC", Host: host, Expect: "TXT：v=DMARC1; p=none|quarantine|reject; rua=mailto:…"}
	c, cancel := sub(ctx, to)
	defer cancel()
	txts, err := r.LookupTXT(c, host)
	if err != nil {
		it.Hint = "查询 " + host + " 失败：" + errText(err) + "；DMARC 未发布，收件方无法校验一致性"
		return it
	}
	it.Records = sortUniq(txts)
	for _, t := range txts {
		low := strings.ToLower(t)
		if !strings.Contains(low, "v=dmarc1") {
			continue
		}
		it.Found = true
		if !strings.Contains(low, "p=none") && !strings.Contains(low, "p=quarantine") && !strings.Contains(low, "p=reject") {
			it.Hint = "DMARC 缺少 p= 策略（none/quarantine/reject）：建议先 p=none 观察，再收紧到 p=reject"
			return it
		}
		if !strings.Contains(low, "rua=") {
			it.Hint = "DMARC 策略可用，但没有 rua= 报告地址：建议补 rua=mailto:dmarc@" + d + " 以便收集聚合报告"
			return it
		}
		it.Hint = "DMARC 合规：" + t
		return it
	}
	if len(txts) > 0 {
		it.Hint = host + " 有 TXT 但不是 v=DMARC1：确认拼写（v=DMARC1; p=none; rua=mailto:dmarc@" + d + "）"
		return it
	}
	it.Hint = "缺少 DMARC：添加 TXT " + host + " = \"v=DMARC1; p=none; rua=mailto:dmarc@" + d + "\""
	return it
}

// ---- MTA-STS ----

// mtaSTSItem 查 RFC 8461 的版本记录 _mta-sts.<domain>（策略正文由 https://mta-sts.<domain>
// /.well-known/mta-sts.txt 提供）。二开需求里把 MTA-STS 写成 _smtp._tls，那是 RFC 8460 的
// TLSRPT 主机名，所以这里按 RFC 拆成两项：MTA-STS 用 _mta-sts，TLSRPT 用 _smtp._tls。
func mtaSTSItem(ctx context.Context, r Resolver, to time.Duration, d string) Item {
	host := "_mta-sts." + d
	it := Item{Kind: "MTA-STS", Host: host, Expect: "TXT：v=STSv1; id=<YYYYMMDDHHMMSS 版本号>"}
	c, cancel := sub(ctx, to)
	defer cancel()
	txts, err := r.LookupTXT(c, host)
	if err != nil {
		it.Hint = "查询 " + host + " 失败：" + errText(err) + "；MTA-STS 未发布（可选项，缺失不影响收发，只影响策略校验）"
		return it
	}
	it.Records = sortUniq(txts)
	for _, t := range txts {
		if strings.Contains(strings.ToLower(t), "v=stsv1") {
			it.Found = true
			it.Hint = "MTA-STS 版本记录已发布；确认可用 HTTPS 取到 https://mta-sts." + d + "/.well-known/mta-sts.txt 且 mx: 列出本域 MX"
			return it
		}
	}
	it.Hint = "缺少 MTA-STS 版本记录：添加 TXT " + host + " = \"v=STSv1; id=" + time.Now().UTC().Format("20060102150405") +
		"\"，并在 https://mta-sts." + d + "/.well-known/mta-sts.txt 发布策略"
	return it
}

// ---- TLS-RPT ----

func tlsRPTItem(ctx context.Context, r Resolver, to time.Duration, d string) Item {
	host := "_smtp._tls." + d
	it := Item{Kind: "TLSRPT", Host: host, Expect: "TXT：v=TLSRPTv1; rua=mailto:…"}
	c, cancel := sub(ctx, to)
	defer cancel()
	txts, err := r.LookupTXT(c, host)
	if err != nil {
		it.Hint = "查询 " + host + " 失败：" + errText(err) + "；TLS 失败报告未配置（可选项）"
		return it
	}
	it.Records = sortUniq(txts)
	for _, t := range txts {
		if strings.Contains(strings.ToLower(t), "v=tlsrptv1") {
			it.Found = true
			if strings.Contains(t, "rua=") {
				it.Hint = "TLSRPT 合规：" + t
			} else {
				it.Hint = "TLSRPT 有 v=TLSRPTv1 但没有 rua=：报告没人收，补 rua=mailto:tlsrpt@" + d
			}
			return it
		}
	}
	it.Hint = "缺少 TLSRPT：添加 TXT " + host + " = \"v=TLSRPTv1; rua=mailto:tlsrpt@" + d + "\""
	return it
}

// ---- PTR ----

func ptrItem(ctx context.Context, r Resolver, to time.Duration, d, ip string) Item {
	it := Item{Kind: "PTR", Host: strings.TrimSpace(ip), Expect: "反向解析指向发信主机名（如 mail." + d + "）"}
	ip = strings.TrimSpace(ip)
	if ip == "" {
		it.Host = ""
		it.Hint = "未提供邮件网关出口 IP，跳过 PTR 校验：确认后按 <IP> 的反向区域添加 PTR 指向 mail." + d +
			"，并保证正向 A 记录与之一致（FCrDNS）"
		return it
	}
	c, cancel := sub(ctx, to)
	defer cancel()
	names, err := r.LookupAddr(c, ip)
	if err != nil {
		it.Hint = "查询 " + ip + " 的 PTR 失败：" + errText(err) + "；PTR 由 IP 归属方（机房/云）维护，需要向他们申请"
		return it
	}
	it.Records = sortUniq(names)
	if len(names) == 0 {
		it.Hint = "缺少 PTR：" + ip + " 没有反向解析，多数收件方会直接退信或进垃圾箱；申请 PTR 指向 mail." + d
		return it
	}
	it.Found = true
	it.Hint = "PTR 已解析到 " + strings.Join(it.Records, ", ") + "；确认对应 A 记录回指 " + ip + "（FCrDNS）"
	return it
}

// ---- 小工具 ----

func normalize(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.Trim(s, "@.")
	if i := strings.IndexAny(s, "/:"); i >= 0 {
		s = s[:i]
	}
	return s
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "查询超时"
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		if dnsErr.IsNotFound {
			return "NXDOMAIN（记录不存在）"
		}
		if dnsErr.IsTemporary || dnsErr.IsTimeout {
			return "临时解析失败"
		}
		return dnsErr.Err
	}
	// 只取错误文本，不拼任何配置信息（本包不接触凭据）。
	return clip(err.Error())
}

func clip(s string) string {
	if len(s) <= 200 {
		return s
	}
	if r := []rune(s); len(r) > 200 {
		return string(r[:200]) + "…"
	}
	return s
}

func sortUniq(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// Summary 汇总各项通过情况，便于存 check_result 之外的快速判断。
func Summary(items []Item) (ok int, missing []string) {
	for _, it := range items {
		if it.Found {
			ok++
			continue
		}
		missing = append(missing, it.Kind)
	}
	return ok, missing
}
