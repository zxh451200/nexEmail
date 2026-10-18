package stalwart

// x:Domain/get 的 dnsZoneFile 是实测字段（本地 0.16.26）：里面就是该域真正在用的 DNS 记录。
// 这个方法的唯一用途是让域名体检自己解析 DKIM selector，所以按名称匹配 + 域不存在的处理要钉住。

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

const zoneFixture = `v1-ed25519-20261017._domainkey.spike.test. IN TXT "v=DKIM1; k=ed25519; p=abc="
v1-rsa-20261017._domainkey.spike.test. IN TXT "v=DKIM1; k=rsa; p=def="`

func TestDomainDNSRecordsMatchesByNameCaseInsensitively(t *testing.T) {
	c, rec := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"list":[` +
			`{"name":"other.test","dnsZoneFile":"ignore me"},` +
			`{"name":"Spike.TEST","dnsZoneFile":` + quote(zoneFixture) + `}]},"c"]]}`))
	})
	got, err := c.DomainDNSRecords(context.Background(), "  Spike.test  ")
	if err != nil {
		t.Fatalf("DomainDNSRecords: %v", err)
	}
	if !strings.Contains(got, "v1-rsa-20261017._domainkey") {
		t.Fatalf("应当返回该域的 dnsZoneFile，实际 %q", got)
	}
	if strings.Contains(got, "ignore me") {
		t.Fatal("按名称匹配错了，拿到了别的域的记录")
	}
	if !strings.Contains(rec.last(t).body, "x:Domain/get") {
		t.Fatalf("应当查 x:Domain/get，实际请求 %s", rec.last(t).body)
	}
}

func TestDomainDNSRecordsUnknownDomainIsNotFound(t *testing.T) {
	c, _ := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {
		_, _ = w.Write([]byte(`{"methodResponses":[["x:Domain/get",{"list":[{"name":"other.test"}]},"c"]]}`))
	})
	_, err := c.DomainDNSRecords(context.Background(), "missing.test")
	if err == nil {
		t.Fatal("域不存在时必须报错，不能回空串让上层以为「没有 DKIM 记录」")
	}
	if !isNotFound(err) {
		t.Fatalf("错误应当可被识别为 notFound，实际 %T: %v", err, err)
	}
}

// 域名空到这一步说明调用方拿不到值：绝不允许发一次「查全部域」的请求去猜。
func TestDomainDNSRecordsEmptyNameMakesNoRequest(t *testing.T) {
	c, rec := newTestClient(t, func(w http.ResponseWriter, _ call, n int) {})
	if _, err := c.DomainDNSRecords(context.Background(), "   "); err == nil {
		t.Fatal("空域名必须报错")
	}
	if rec.count() != 0 {
		t.Fatalf("空域名不该发请求，实际发了 %d 次", rec.count())
	}
}

func quote(s string) string {
	b, err := json.Marshal(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}
