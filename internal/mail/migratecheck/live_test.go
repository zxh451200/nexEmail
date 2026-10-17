package migratecheck

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	dmysql "github.com/go-sql-driver/mysql"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	gormlog "gorm.io/gorm/logger"
)

// 真库执行闸：解析一致性挡不住引擎语法差异（比如 MariaDB 的 `ADD COLUMN (a,b)` 括号形式、
// Postgres 的 DOUBLE PRECISION vs MySQL 的 DOUBLE），只有真执行才会暴露。
//
// 默认跳过。要跑就指一个**空的专用库**（会建表，也会删表）：
//
//	NEXADMIN_VERIFY_ENGINE=mysql   NEXADMIN_VERIFY_DSN="root@tcp(127.0.0.1:3306)/nexmail_verify?parseTime=true" \
//	  go test ./internal/mail/migratecheck/ -run TestLiveMigrations -v
//
//	NEXADMIN_VERIFY_ENGINE=postgres NEXADMIN_VERIFY_DSN="host=127.0.0.1 user=postgres password=... dbname=nexmail_verify port=5432 sslmode=disable" \
//	  go test ./internal/mail/migratecheck/ -run TestLiveMigrations -v
//
// mariadb 走 mysql 驱动，用 NEXADMIN_VERIFY_ENGINE=mysql 即可。
//
// 多包一起跑时要带 `-p 1`：sync 与 mailaccount 的真库闸用同一个专用库、同一批表名，
// 并行会互相删表，红的是闸而不是代码。
func TestLiveMigrations(t *testing.T) {
	engine := strings.ToLower(strings.TrimSpace(os.Getenv("NEXADMIN_VERIFY_ENGINE")))
	dsn := strings.TrimSpace(os.Getenv("NEXADMIN_VERIFY_DSN"))
	if engine == "" || dsn == "" {
		t.Skip("未设置 NEXADMIN_VERIFY_ENGINE / NEXADMIN_VERIFY_DSN，跳过真库执行（假上游测试从不执行 SQL，这条才是语法闸）")
	}
	if engine == "mariadb" {
		engine = "mysql"
	}

	db := open(t, engine, dsn)

	// 结构真的落到了库里，并且关键列在（cred_cipher 是密文列，绝不能少）
	want := map[string][]string{
		"maildomain":        {"domain", "dkim_selector", "checked_at", "check_result"},
		"mailaccount":       {"cred_cipher", "stalwart_account_id", "stalwart_principal_id", "stalwart_domain_id", "last_used_at"},
		"mail_app_password": {"account_id", "cred_cipher", "app_password_id", "revoked"},
		"mail_alias":        {"account_id", "alias"},
		"mail_sync_log":     {"kind", "target", "status", "attempts"},
	}
	// 先登记清理再建表：中途 t.Fatalf 也要把表删干净，否则专用库里留下半套结构，
	// 下一条真库测试会撞上「表已存在」，看起来像代码坏了。
	t.Cleanup(func() {
		if os.Getenv("NEXADMIN_VERIFY_KEEP") != "1" {
			dropAll(t, db, want)
		} else {
			t.Log("NEXADMIN_VERIFY_KEEP=1：保留建出来的表")
		}
	})

	root := moduleRoot(t)
	dir := filepath.Join(root, "migrations", "business", engine)
	files, _ := filepath.Glob(filepath.Join(dir, "*.sql"))
	sort.Strings(files)
	if len(files) == 0 {
		t.Fatalf("%s: 没有 SQL 文件", dir)
	}

	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		text := stripComments(strings.ReplaceAll(string(raw), "\r\n", "\n"))
		for i, stmt := range strings.Split(text, ";") {
			stmt = strings.TrimSpace(stmt)
			if stmt == "" {
				continue
			}
			if err := db.Exec(stmt).Error; err != nil {
				t.Fatalf("%s 第 %d 条语句执行失败: %v\n语句: %s", filepath.Base(f), i+1, err, oneLine(stmt))
			}
		}
		t.Logf("%s 执行通过", filepath.Base(f))
	}

	for table, cols := range want {
		if !db.Migrator().HasTable(table) {
			t.Errorf("表 %s 没建出来", table)
			continue
		}
		for _, c := range cols {
			if !db.Migrator().HasColumn(table, c) {
				t.Errorf("表 %s 缺列 %s", table, c)
			}
		}
	}
}

func open(t *testing.T, engine, dsn string) *gorm.DB {
	t.Helper()
	var dialector gorm.Dialector
	switch engine {
	case "mysql":
		// 连接超时交给驱动参数；这里再加一层 DSN 校验，避免 parseTime 缺失导致的隐式失败
		if _, err := dmysql.ParseDSN(dsn); err != nil {
			t.Fatalf("MySQL DSN 不合法: %v", err)
		}
		dialector = mysql.New(mysql.Config{DSN: dsn})
	case "postgres":
		dialector = postgres.Open(dsn)
	default:
		t.Fatalf("NEXADMIN_VERIFY_ENGINE 只支持 mysql|postgres（mariadb 走 mysql），得到 %q", engine)
	}
	db, err := gorm.Open(dialector, &gorm.Config{
		Logger: gormlog.Default.LogMode(gormlog.Silent),
	})
	if err != nil {
		t.Fatalf("连库失败（确认这是空的专用库，不要指到有数据的库）: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetConnMaxLifetime(time.Minute)
	return db
}

func dropAll(t *testing.T, db *gorm.DB, tables map[string][]string) {
	t.Helper()
	// 只删本次建出来的 mail_* 表，绝不碰别的表
	names := make([]string, 0, len(tables))
	for name := range tables {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if err := db.Migrator().DropTable(name); err != nil {
			t.Errorf("清理 %s 失败: %v", name, err)
		}
	}
}
