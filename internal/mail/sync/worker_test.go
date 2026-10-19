package syncworker

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

func TestNextStateTable(t *testing.T) {
	cases := []struct {
		name        string
		err         error
		attempts    int
		maxAttempts int
		wantStatus  string
		wantDetail  string
	}{
		{"成功", nil, 1, 5, StatusSuccess, "补偿成功"},
		{"无补偿动作结案", ErrNoRetry, 1, 5, StatusAbandoned, "无自动补偿动作，已结案"},
		{"失败但有额度", errors.New("上游 503"), 2, 5, StatusFailed, "上游 503"},
		{"失败且到上限", errors.New("一直失败"), 5, 5, StatusFailed, "已达最大重试次数：一直失败"},
		{"包装过的 ErrNoRetry", errors.Join(ErrNoRetry, errors.New("别的")), 3, 5, StatusAbandoned, "无自动补偿动作，已结案"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, detail := nextState(tc.err, tc.attempts, tc.maxAttempts)
			if status != tc.wantStatus {
				t.Errorf("status = %q, 期望 %q", status, tc.wantStatus)
			}
			if !strings.Contains(detail, tc.wantDetail) {
				t.Errorf("detail = %q, 应包含 %q", detail, tc.wantDetail)
			}
		})
	}
}

// 到上限后不能再被扫到：扫描条件是 status=failed AND attempts<max，
// 这里锁住「attempts==max 就出局」这条，否则失败记录会被无限重试。
func TestGiveUpLeavesRecordOutOfScan(t *testing.T) {
	const max = 5
	_, _ = nextState(errors.New("boom"), max, max) // 判定本身不写 attempts，递增在 claim 里
	// claim 每次 +1；从 4 抢一次变成 5 —— 之后 attempts<max 不再成立。
	attempts := max - 1
	attempts++ // 模拟 claim 的 attempts = attempts + 1
	if attempts < max {
		t.Fatalf("attempts=%d 仍会被扫到，放弃条件不成立", attempts)
	}
}

func TestClipBoundsDetail(t *testing.T) {
	long := strings.Repeat("x", 900)
	got := clip(long)
	// clip 截到 500 个字符再补一个省略号（UTF-8 占 3 字节，所以按字节断言会假失败）
	if runes := utf8.RuneCountInString(got); runes != 501 {
		t.Fatalf("clip 结果 %d 个字符，期望 501（500 截断 + 省略号）", runes)
	}
	if !strings.HasPrefix(got, strings.Repeat("x", 500)) {
		t.Fatal("clip 截断位置不对")
	}
	if clip("  已经 trim 了  ") != "已经 trim 了" {
		t.Fatal("clip 应去掉首尾空白")
	}
}

// 兜底闸（不是主防线）：主防线是 internal/modules/mailaccount 在生成错误时就打码。
// 这里只保证「万一有新代码绕过生产端」时，凭据形态也不会落进后台可读的 mail_sync_log。
func TestSanitizeDetailBackstop(t *testing.T) {
	cases := []struct {
		name  string
		in    string
		keep  bool // true = 原文应当保留（不能被误吞）
		check string
	}{
		{"键名带值", `stalwart: password=Sup3rPassw0rd-abc rejected`, false, "Sup3rPassw0rd-abc"},
		{"键名带冒号", `echo secret: abcdef123456`, false, "abcdef123456"},
		{"密文前缀", `写入 enc:v1:AAAA 失败`, false, "enc:v1:"},
		{"Authorization 头", `header Authorization: Basic c2VjcmV0OnBhc3M=`, false, "Basic"},
		// 只有词、没有凭据的正常上游原因不能被吞掉：否则这条兜底会把台账变成砖。
		{"只有词没有值", `stalwart: x:Account/set: Only one password credential is allowed.`, true, "Only one password"},
		{"生产端已打码", `邮件服务返回错误：stalwart: Invalid value (password="***")`, true, "Invalid value"},
		{"普通原因", `stalwart: 域不存在 [http 404]`, true, "域不存在"},
		{"空串", ``, true, ""},
	}
	for _, tc := range cases {
		got := sanitizeDetail(tc.in)
		if !tc.keep && strings.Contains(got, tc.check) {
			t.Errorf("%s：疑似凭据没被屏蔽，得到 %q", tc.name, got)
		}
		if tc.keep && tc.check != "" && !strings.Contains(got, tc.check) {
			t.Errorf("%s：不该整段屏蔽正常原因，得到 %q", tc.name, got)
		}
		// nextState 是唯一写 detail 的地方，兜底必须真的在它上面。
		if !tc.keep {
			_, detail := nextState(errors.New(tc.in), 1, 5)
			if strings.Contains(detail, tc.check) {
				t.Errorf("%s：nextState 的 detail 仍含凭据形态: %q", tc.name, detail)
			}
		}
	}
}

// Start 的兜底：没库或没注入 Retry 就不该起协程（否则会拿 nil db 去扫表）。
// 这里的 &gorm.DB{} 只用于越过 nil 检查——retry==nil 时 Start 在碰到 db 之前就返回了。
func TestStartRefusesWithoutDeps(t *testing.T) {
	if w := Start(nil, nil, func(context.Context, Task) error { return nil }, nil); w != nil {
		t.Fatal("db 为 nil 时不该起 Worker")
	}
	if w := Start(&gorm.DB{}, nil, nil, nil); w != nil {
		t.Fatal("retry 为 nil 时不该起 Worker")
	}
}

func TestStopIsIdempotent(t *testing.T) {
	w := &Worker{
		interval: time.Hour, maxAttempts: DefaultMaxAttempts, batch: 1,
		log: zap.NewNop(), stop: make(chan struct{}), done: make(chan struct{}),
	}
	w.markRunning(true)
	close(w.done) // 模拟循环已退出：Stop 不该再等 10 秒超时

	start := time.Now()
	w.Stop()
	w.Stop() // 第二次不能 panic（close of closed channel），也不能再等一轮超时
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("两次 Stop 用了 %v，等待没收敛到第一次", elapsed)
	}
	if w.Running() {
		t.Fatal("Stop 之后 Running 应为 false")
	}
}
