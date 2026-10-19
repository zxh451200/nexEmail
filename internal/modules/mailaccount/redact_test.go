package mailaccount

import (
	"errors"
	"strings"
	"testing"
)

// 这条守的是"上游原文不许顺 c.Errors 进请求日志/操作日志"：
// 框架的 core/middleware 与 modules/log 都会把 c.Errors.String() 落盘，
// 所以别名推送这类手工 Wrap 的错误必须先过 redacted（打码）且不能断链。
func TestRedactedKeepsChainAndHidesAdminPassword(t *testing.T) {
	s, _, _ := newTestSvc(t)
	s.cfg = readyBasicConfig()  // 带 Basic 管理员口令，打码才有东西可打
	pw := s.cfg.AdminPassword()
	if pw == "" {
		t.Fatal("夹具里没有管理员口令，这条测试就是空跑——先补配置")
	}
	cause := errors.New("upstream 401: bad credentials for admin@corp.example (password=" + pw + ")")
	got := s.redacted(cause)

	if strings.Contains(got.Error(), pw) {
		t.Fatalf("错误文本里还带着管理员口令：%q", got.Error())
	}
	if !errors.Is(got, cause) {
		t.Fatal("打码包装把错误链断了：调用方按 errors.Is 判定失败的路径会失效")
	}
	// 负证据：原错误本身确实带着口令，否则上面的断言测不到东西
	if !strings.Contains(cause.Error(), pw) {
		t.Fatal("夹具没有真的把口令放进错误里，断言无效")
	}
}
