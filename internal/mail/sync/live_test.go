package syncworker

import (
	"context"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	dmysql "github.com/go-sql-driver/mysql"
	"go.uber.org/zap"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	gormlog "gorm.io/gorm/logger"

	"nexemail/core/tenant"
)

// 抢占语义只在真数据库上才算验过：claim 的正确性靠「条件更新 + RowsAffected==1」，
// 任何内存假件都只是在验证我自己写的假件。默认跳过，给 DSN 才跑。
//
//	NEXADMIN_VERIFY_ENGINE=mysql NEXADMIN_VERIFY_DSN="root@tcp(127.0.0.1:3306)/nexmail_verify?parseTime=true" \
//	  go test -p 1 ./internal/mail/sync/ -run TestLiveClaim -v
//
// 必须带 `-p 1`（或一次只跑一个包）：migratecheck 与 mailaccount 的真库闸共用同一个专用库，
// 三个包都建/删 mail_sync_log，并行跑会互相删表，报出与代码无关的红。
func TestLiveClaimIsExclusive(t *testing.T) {
	engine := strings.ToLower(os.Getenv("NEXADMIN_VERIFY_ENGINE"))
	dsn := os.Getenv("NEXADMIN_VERIFY_DSN")
	if engine == "" || dsn == "" {
		t.Skip("未设置 NEXADMIN_VERIFY_ENGINE / NEXADMIN_VERIFY_DSN，跳过真库抢占测试")
	}
	if engine == "mariadb" {
		engine = "mysql"
	}
	db := openLive(t, engine, dsn)
	if err := db.Migrator().DropTable(&row{}); err != nil {
		t.Logf("清理旧表: %v", err)
	}
	if err := db.AutoMigrate(&row{}); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	t.Cleanup(func() { _ = db.Migrator().DropTable(&row{}) })

	id := testID()
	seed := row{ID: id, TenantID: 1, Kind: SyncKindProbe, Target: "t1",
		Status: StatusFailed, Attempts: 0, UpdatedAt: time.Now().UTC()}
	// 手工补 TenantModel 需要的字段：这里只借 row 的列定义，不依赖业务模块。
	if err := db.Create(&seed).Error; err != nil {
		t.Fatalf("插入测试记录失败: %v", err)
	}

	w := &Worker{db: db, log: zap.NewNop(), retry: func(context.Context, Task) error { return nil },
		interval: time.Hour, maxAttempts: DefaultMaxAttempts, batch: DefaultBatch,
		stop: make(chan struct{}), done: make(chan struct{})}

	const goroutines = 8
	var claimed atomic.Int64
	var wg sync.WaitGroup
	ctx := tenant.Skip(context.Background())
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if w.claim(ctx, seed.ID) {
				claimed.Add(1)
			}
		}()
	}
	wg.Wait()

	if got := claimed.Load(); got != 1 {
		t.Fatalf("%d 个实例同时抢同一条记录，成功 %d 次，期望恰好 1 次", goroutines, got)
	}
	var after row
	if err := db.Where("id = ?", seed.ID).First(&after).Error; err != nil {
		t.Fatal(err)
	}
	if after.Status != StatusRunning {
		t.Errorf("status = %q, 期望 %q", after.Status, StatusRunning)
	}
	if after.Attempts != 1 {
		t.Errorf("attempts = %d, 期望 1（抢一次只加一次）", after.Attempts)
	}

	// 已经被抢走的行不能再被抢（否则同一件事会被做多次）
	if w.claim(ctx, seed.ID) {
		t.Fatal("running 状态的记录不该再次被抢占")
	}
}

// recoverStale 的语义也要在真库上看：进程被杀留下的 running 行，超过阈值要能放回 failed。
func TestLiveRecoverStale(t *testing.T) {
	engine := strings.ToLower(os.Getenv("NEXADMIN_VERIFY_ENGINE"))
	dsn := os.Getenv("NEXADMIN_VERIFY_DSN")
	if engine == "" || dsn == "" {
		t.Skip("未设置 NEXADMIN_VERIFY_ENGINE / NEXADMIN_VERIFY_DSN，跳过真库中断恢复测试")
	}
	if engine == "mariadb" {
		engine = "mysql"
	}
	db := openLive(t, engine, dsn)
	if err := db.Migrator().DropTable(&row{}); err != nil {
		t.Logf("清理旧表: %v", err)
	}
	if err := db.AutoMigrate(&row{}); err != nil {
		t.Fatalf("建表失败: %v", err)
	}
	t.Cleanup(func() { _ = db.Migrator().DropTable(&row{}) })

	id := testID()
	stale := row{ID: id, TenantID: 1, Kind: SyncKindProbe, Target: "t2", Status: StatusRunning,
		Attempts: 1, UpdatedAt: time.Now().UTC().Add(-staleAfter - time.Minute)}
	if err := db.Create(&stale).Error; err != nil {
		t.Fatal(err)
	}
	freshID := testID()
	fresh := row{ID: freshID, TenantID: 1, Kind: SyncKindProbe, Target: "t3", Status: StatusRunning,
		Attempts: 1, UpdatedAt: time.Now().UTC()}
	if err := db.Create(&fresh).Error; err != nil {
		t.Fatal(err)
	}

	w := &Worker{db: db, log: zap.NewNop(), maxAttempts: DefaultMaxAttempts, batch: DefaultBatch,
		stop: make(chan struct{}), done: make(chan struct{})}
	w.recoverStale(context.Background())

	var gotOld, gotNew row
	if err := db.Where("id = ?", int64(id)).First(&gotOld).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where("id = ?", int64(freshID)).First(&gotNew).Error; err != nil {
		t.Fatal(err)
	}
	if gotOld.Status != StatusFailed {
		t.Errorf("超时 running 行 status = %q, 期望放回 %q", gotOld.Status, StatusFailed)
	}
	if gotNew.Status != StatusRunning {
		t.Errorf("还在阈值内的行被误回收: %q", gotNew.Status)
	}
}

// SyncKindProbe 只是本测试用的 kind 值，不与业务模块的常量重名。
const SyncKindProbe = "probe"

func openLive(t *testing.T, engine, dsn string) *gorm.DB {
	t.Helper()
	var dialector gorm.Dialector
	switch engine {
	case "mysql":
		if _, err := dmysql.ParseDSN(dsn); err != nil {
			t.Fatalf("MySQL DSN 不合法: %v", err)
		}
		dialector = mysql.New(mysql.Config{DSN: dsn})
	case "postgres":
		dialector = postgres.Open(dsn)
	default:
		t.Fatalf("只支持 mysql|postgres，得到 %q", engine)
	}
	db, err := gorm.Open(dialector, &gorm.Config{Logger: gormlog.Default.LogMode(gormlog.Silent)})
	if err != nil {
		t.Fatalf("连库失败（请指向一个空的专用库）: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetConnMaxLifetime(time.Minute)
	sqlDB.SetMaxOpenConns(16)
	return db
}

// testID 只需在该测试进程内唯一 —— 这张表没有雪花约束，别把 idgen 拉进来。
var idSeq atomic.Int64

func testID() int64 {
	return time.Now().UnixNano()/1000 + idSeq.Add(1)
}
