package maildomain

// 体检出口的接线证明：Service 到底把「哪个域名、解析出的哪个 DKIM selector、
// 哪个发信出口 IP」交给了 dnscheck。dnscheck 本身有假解析器可注入，但这一层
// 之前没有任何断言——写死在这里才能防止 IP/selector 在某次重构里悄悄丢掉。

import (
	"context"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"
	"gorm.io/driver/mysql"
	"gorm.io/gorm"
	gormlog "gorm.io/gorm/logger"

	"nexemail/internal/mail/dnscheck"
	"nexemail/pkg/idgen"
)

type capturedCall struct {
	domain   string
	selector string
	opt      dnscheck.Options
}

func newCheckSvc(t *testing.T, opts ...Option) (*Service, sqlmock.Sqlmock) {
	t.Helper()
	if err := idgen.Init(1); err != nil {
		t.Fatal(err)
	}
	sqlDB, mock, err := sqlmock.New()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	db, err := gorm.Open(mysql.New(mysql.Config{Conn: sqlDB, SkipInitializeWithVersion: true}),
		&gorm.Config{DisableAutomaticPing: true, SkipDefaultTransaction: true, Logger: gormlog.Discard})
	if err != nil {
		t.Fatal(err)
	}
	return NewService(db, opts...), mock
}

func domainRow() *sqlmock.Rows {
	return sqlmock.NewRows([]string{"id", "tenant_id", "domain", "dkim_selector", "checked_at", "check_result", "remark"}).
		AddRow(int64(5001), int64(1), "corp.example", "", nil, "", "")
}

const zoneWithRSA = "v1-ed25519-20261017._domainkey.corp.example. IN TXT \"v=DKIM1; k=ed25519; p=aa=\"\n" +
	"v1-rsa-20261017._domainkey.corp.example. IN TXT \"v=DKIM1; k=rsa; p=bb=\""

func TestCheckHandsResolvedSelectorAndEgressIPToDNSCheck(t *testing.T) {
	var call capturedCall
	s, mock := newCheckSvc(t,
		WithZoneRecords(&fakeZone{text: zoneWithRSA}),
		WithServerIP("  203.0.113.7  "), // 配置里带空白也要清掉：IP 要进 in-addr.arpa 的拼法
		WithChecker(func(_ context.Context, domain, selector string, opt dnscheck.Options) ([]dnscheck.Item, error) {
			call = capturedCall{domain: domain, selector: selector, opt: opt}
			return []dnscheck.Item{{Kind: "PTR", Host: opt.ServerIP, Found: true}}, nil
		}))

	mock.ExpectQuery("FROM `maildomain`").WillReturnRows(domainRow())
	mock.ExpectExec("UPDATE `maildomain`").WillReturnResult(sqlmock.NewResult(0, 1))

	items, err := s.Check(context.Background(), idgen.ID(5001))
	if err != nil {
		t.Fatal(err)
	}
	if call.domain != "corp.example" {
		t.Errorf("体检的域名 = %q", call.domain)
	}
	if call.selector != "v1-rsa-20261017" {
		t.Errorf("传给 dnscheck 的 selector = %q, 期望从上游 zone 解析出的 v1-rsa-20261017", call.selector)
	}
	if call.opt.ServerIP != "203.0.113.7" {
		t.Errorf("传给 dnscheck 的出口 IP = %q, 期望 203.0.113.7（PTR 项全靠它）", call.opt.ServerIP)
	}
	if len(items) != 1 || !items[0].Found {
		t.Fatalf("体检结果没原样返回: %+v", items)
	}
	if e := mock.ExpectationsWereMet(); e != nil {
		t.Fatalf("SQL 期望未满足: %v", e)
	}
}

// 没配出口 IP 时必须传空串：绝不能拿站点地址、MX 目标或任何东西「猜」一个 IP 去反查，
// 那样给出的 PTR 通过/缺失都是假信号。
func TestCheckWithoutEgressIPPassesEmptyString(t *testing.T) {
	var got dnscheck.Options
	s, mock := newCheckSvc(t, WithChecker(
		func(_ context.Context, _, _ string, opt dnscheck.Options) ([]dnscheck.Item, error) {
			got = opt
			return nil, nil
		}))
	mock.ExpectQuery("FROM `maildomain`").WillReturnRows(domainRow())
	mock.ExpectExec("UPDATE `maildomain`").WillReturnResult(sqlmock.NewResult(0, 1))

	if _, err := s.Check(context.Background(), idgen.ID(5001)); err != nil {
		t.Fatal(err)
	}
	if got.ServerIP != "" {
		t.Fatalf("未配置出口 IP 却传了 %q", got.ServerIP)
	}
}
