// Package syncworker 是管理面变更的补偿器：把 mail_sync_log 里 status=failed 的记录重试到成功或放弃。
//
// 为什么不用框架的 core/job：它只有手工 Retry、没有 cron 触发，且 runner 依赖 exportcenter 模块启用，
// 正确性不能压在它上面。这里用 ticker + 数据库条件更新抢占（rows_affected=1 才干活），多实例同时到点
// 也只有一个会处理同一条记录。思路取自 modules/system/backup/run.go，但没有改动那个文件。
//
// 本包不认识任何业务字段语义：怎么重试由调用方注入 Retry（见 internal/modules/mailaccount）。
// 日志与 detail 里绝不写凭据。
package syncworker

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/tenant"
)

// 默认节奏与上限。
const (
	DefaultInterval    = 30 * time.Second
	DefaultMaxAttempts = 5
	DefaultBatch       = 20
	staleAfter         = 10 * time.Minute
)

// 状态取值（与 mail_sync_log.status 列一致）。
const (
	StatusFailed  = "failed"
	StatusRunning = "running"
	StatusSuccess = "success"
	// StatusAbandoned 是"不会自动补偿、但也没有成功"的终态。
	// 以前 ErrNoRetry 被记成 StatusSuccess（详情写"无自动补偿动作，已结案"），
	// 结果是一笔**失败**的改密在台账里显示成成功——失败被写成了成功，是最不能接受的一类记账。
	StatusAbandoned = "abandoned"
)

// Task 是一条待补偿的日志行（只带定位信息，不带凭据）。
type Task struct {
	ID       int64
	TenantID int64
	Kind     string
	Target   string
	Attempts int
}

// ErrNoRetry 表示这类记录没有可自动补偿的动作（比如口令签发失败），
// Worker 会把它结案成 success + 说明，而不是反复重试。
var ErrNoRetry = errors.New("syncworker: 无自动补偿动作")

// Retry 执行一次补偿：返回 nil 表示这条记录已经完成。
type Retry func(ctx context.Context, tk Task) error

// row 是 mail_sync_log 的最小映射（本包不依赖业务模块，避免循环导入）。
type row struct {
	ID        int64     `gorm:"column:id"`
	TenantID  int64     `gorm:"column:tenant_id"`
	Kind      string    `gorm:"column:kind"`
	Target    string    `gorm:"column:target"`
	Status    string    `gorm:"column:status"`
	Attempts  int       `gorm:"column:attempts"`
	UpdatedAt time.Time `gorm:"column:updated_at"`
}

func (row) TableName() string { return "mail_sync_log" }

// Worker 是补偿循环。
type Worker struct {
	db          *gorm.DB
	log         *zap.Logger
	retry       Retry
	interval    time.Duration
	maxAttempts int
	batch       int

	stopOnce sync.Once
	stop     chan struct{}
	done     chan struct{}
	running  bool
	mu       sync.Mutex
}

// Option 调整 Worker 参数（测试里缩短 interval / maxAttempts）。
type Option func(*Worker)

func WithInterval(d time.Duration) Option { return func(w *Worker) { w.interval = d } }

func WithMaxAttempts(n int) Option { return func(w *Worker) { w.maxAttempts = n } }

func WithBatch(n int) Option { return func(w *Worker) { w.batch = n } }

// Start 起一个后台循环并把收尾登记到 onClose（d.OnClose 的形状）。
// onClose 为 nil 时调用方需要自己 Stop()。retry 为 nil 直接不起循环（没配好就别占着 ticker）。
func Start(db *gorm.DB, l *zap.Logger, retry Retry, onClose func(func()), opts ...Option) *Worker {
	if db == nil || retry == nil {
		return nil
	}
	if l == nil {
		l = zap.NewNop()
	}
	w := &Worker{
		db: db, log: l, retry: retry,
		interval: DefaultInterval, maxAttempts: DefaultMaxAttempts, batch: DefaultBatch,
		stop: make(chan struct{}), done: make(chan struct{}),
	}
	for _, o := range opts {
		o(w)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		defer close(w.done)
		defer cancel()
		w.Loop(ctx)
	}()
	w.markRunning(true)
	if onClose != nil {
		onClose(w.Stop)
	}
	return w
}

// Stop 收尾：停 ticker 并等当前一轮结束。整个收尾只做一次——
// 等待放在 Once 里面，否则第二次调用会再白等一轮超时。
func (w *Worker) Stop() {
	w.stopOnce.Do(func() {
		close(w.stop)
		select {
		case <-w.done:
		case <-time.After(10 * time.Second):
			w.log.Warn("syncworker: stop 超时，循环仍在跑")
		}
	})
	w.markRunning(false)
}

func (w *Worker) markRunning(v bool) {
	w.mu.Lock()
	w.running = v
	w.mu.Unlock()
}

// Running 报告循环是否在跑（健康检查 / 测试用）。
func (w *Worker) Running() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.running
}

// Loop 先做一次中断恢复，然后按 interval 轮询；ctx 取消或 Stop 后退出。
func (w *Worker) Loop(ctx context.Context) {
	w.recoverStale(ctx)
	t := time.NewTicker(w.interval)
	defer t.Stop()
	for {
		w.Tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-w.stop:
			return
		case <-t.C:
		}
	}
}

// Tick 处理一批 failed 记录，返回本轮真正干活的条数。
func (w *Worker) Tick(ctx context.Context) int {
	w.recoverStale(ctx)
	// 跨租户扫描：补偿器属于平台后台逻辑，用 tenant.Skip 后再按行自己的 tenant_id 定位。
	sctx := tenant.Skip(ctx)
	var rows []row
	if err := w.db.WithContext(sctx).
		Where("status = ? AND attempts < ?", StatusFailed, w.maxAttempts).
		Order("id ASC").Limit(w.batch).
		Find(&rows).Error; err != nil {
		w.log.Warn("syncworker: 扫描失败记录出错", zap.Error(err))
		return 0
	}
	n := 0
	for _, r := range rows {
		if w.claim(sctx, r.ID) {
			n++
			w.process(sctx, r)
		}
	}
	return n
}

// claim 用一次条件更新抢占记录：只有一个实例能把它从 failed 改成 running。
func (w *Worker) claim(ctx context.Context, id int64) bool {
	res := w.db.WithContext(ctx).Model(&row{}).
		Where("id = ? AND status = ?", id, StatusFailed).
		Updates(map[string]any{
			"status":     StatusRunning,
			"attempts":   gorm.Expr("attempts + 1"),
			"updated_at": time.Now().UTC(),
		})
	return res.Error == nil && res.RowsAffected == 1
}

// process 调注入的 Retry，并回写状态。
func (w *Worker) process(ctx context.Context, r row) {
	tk := Task{ID: r.ID, TenantID: r.TenantID, Kind: r.Kind, Target: r.Target, Attempts: r.Attempts + 1}
	err := w.retry(ctx, tk)
	status, detail := nextState(err, tk.Attempts, w.maxAttempts)
	upd := map[string]any{"status": status, "detail": detail, "updated_at": time.Now().UTC()}
	switch {
	case errors.Is(err, ErrNoRetry):
		w.log.Info("syncworker: 无自动补偿动作，结案", zap.Int64("logId", r.ID), zap.String("kind", r.Kind))
	case err == nil:
		w.log.Info("syncworker: 补偿成功", zap.Int64("logId", r.ID), zap.String("kind", r.Kind))
	default:
		w.log.Warn("syncworker: 补偿失败",
			zap.Int64("logId", r.ID), zap.String("kind", r.Kind),
			zap.Int("attempts", tk.Attempts), zap.Bool("giveUp", status == StatusFailed && tk.Attempts >= w.maxAttempts),
			zap.Error(err))
	}
	if e := w.db.WithContext(ctx).Model(&row{}).Where("id = ?", r.ID).Updates(upd).Error; e != nil {
		w.log.Error("syncworker: 回写状态失败", zap.Int64("logId", r.ID), zap.Error(e))
	}
}

// recoverStale 把进程中断留下的 running 行放回 failed（超阈值才动，避免抢正在跑的行）。
func (w *Worker) recoverStale(ctx context.Context) {
	res := w.db.WithContext(tenant.Skip(ctx)).Model(&row{}).
		Where("status = ? AND updated_at < ?", StatusRunning, time.Now().UTC().Add(-staleAfter)).
		Updates(map[string]any{"status": StatusFailed, "updated_at": time.Now().UTC()})
	if res.Error != nil {
		w.log.Warn("syncworker: 恢复中断记录失败", zap.Error(res.Error))
	}
}

// nextState 是补偿的状态判定表（纯函数，单独测）：
// 成功/结案 → success；失败但还有额度 → failed 继续重试；失败且已到上限 → failed 且不再被扫描（attempts 已达阈值）。
//
// detail 一律过 sanitizeDetail：本包不认识凭据，补偿路径（RetryFromLog → doProvision /
// SetPrincipalActive）也拿不到明文，所以主防线必须在生产端 ——
// internal/modules/mailaccount/gateway.go 的 s.upstreamErr / safeText 才是打码出口，
// 它保证离开那个包的 error 天然不含凭据。这里只是最后一道**兜底**（形态判定，不是主防线）：
// 万一某条新代码绕过了生产端，也别让凭据明文落进后台可读的 mail_sync_log。
func nextState(err error, attempts, maxAttempts int) (status, detail string) {
	switch {
	case errors.Is(err, ErrNoRetry):
		// 终态但不是成功：这类失败（例如改密失败）没有自动补救动作，只能人工重来。
		// 记成 abandoned，调度器只捞 failed，所以它不会再被重试，也不会冒充成功。
		return StatusAbandoned, "无自动补偿动作，已结案"
	case err == nil:
		return StatusSuccess, "补偿成功"
	case attempts >= maxAttempts:
		return StatusFailed, clip(sanitizeDetail("已达最大重试次数：" + err.Error()))
	default:
		return StatusFailed, clip(sanitizeDetail(err.Error()))
	}
}

// suspectCredential 只按**形态**识别，不知道也不猜测任何真实凭据。两个条件缺一不可：
//   - 凭据类键名 + 分隔符 + 值（password: xxx / secret=xxx / Authorization: Basic …）；
//     键名后面必须真的跟了值，否则会把 "Only one password credential is allowed."
//     这类**只有词、没有凭据**的正常上游原因一起吞掉；
//   - 值不是生产端留下的打码标记（***）：已经打码过的 detail 要放行，
//     不然这道兜底会把后台唯一能看懂的那句原因也抹掉。
//
// 密文前缀（enc:v1:）单独判：它出现在 detail 里就是违规，不需要键名上下文。
var suspectCredential = regexp.MustCompile(
	`(?i)(?:password|passwd|secret|api[_-]?key|authorization|credential)s?\s*[:=]\s*(\S+)`)

const (
	// secretPrefixMark 与 core/secret.Prefix 同值。这里写字面量而不 import：
	// syncworker 刻意不依赖业务侧任何包（见文件头「本包不认识业务字段」），
	// 为一个常量拉一条依赖不值当——但它变了必须同步改这里。
	secretPrefixMark = "enc:v1:"
	// redactionMark 与 internal/modules/mailaccount 的打码标记同值，理由同上。
	redactionMark = "***"
)

// sanitizeDetail 是兜底：命中疑似凭据形态就**整段替换**，宁可丢掉这条线索，
// 也不留任何可能是凭据的尾巴（局部替换或截断都可能留下残片）。
func sanitizeDetail(s string) string {
	if s == "" {
		return s
	}
	if strings.Contains(s, secretPrefixMark) {
		return dropSuspectDetail
	}
	for _, m := range suspectCredential.FindAllStringSubmatch(s, -1) {
		if strings.Trim(m[1], "\"'`,;()[]{}") == redactionMark {
			continue // 生产端已经打码过：这条 detail 可以留。
		}
		return dropSuspectDetail
	}
	return s
}

// dropSuspectDetail 指明去哪儿看原因：屏蔽之后运维至少知道该找哪一层。
const dropSuspectDetail = "detail 命中疑似凭据的形态，已整段屏蔽（打码出口在 internal/modules/mailaccount/gateway.go）"

func clip(s string) string {
	// detail 只是给人看的线索：截断即可，本包不接触凭据，无需再打码。
	// 按 rune 截，避免把中文错误切成乱码。
	s = strings.TrimSpace(s)
	if len(s) <= 500 {
		return s
	}
	if r := []rune(s); len(r) > 500 {
		return string(r[:500]) + "…"
	}
	return s
}
