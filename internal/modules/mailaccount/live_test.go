package mailaccount

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"nexemail/core/config"
	"nexemail/core/database"
	"nexemail/core/response"
	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

// 真库闸门：别名这条路径的正确性全押在两件事上——
//  1. `SELECT ... FOR UPDATE` 真的把账号行锁住，两个并发新增不会各推一份全量列表而互相覆盖；
//  2. 唯一索引 (tenant_id, alias) 冲突真的被翻成 409，而不是 500。
//
// sqlmock 只按正则匹配、从不执行 SQL，这两条它一条也证不了，所以单独设闸。
// 走的是生产同一个 database.Open（租户 scope 插件必须一起装上是前提），
// 指向**空的专用库**：会按 migrations/business/<engine> 建表，测完 DROP。
//
//	NEXADMIN_VERIFY_ENGINE=mysql NEXADMIN_VERIFY_HOST=127.0.0.1 NEXADMIN_VERIFY_PORT=3306 \
//	NEXADMIN_VERIFY_USER=root NEXADMIN_VERIFY_PASSWORD=... NEXADMIN_VERIFY_NAME=nexmail_verify \
//	  go test -p 1 ./internal/modules/mailaccount/ -run TestLive -v
//
// `-p 1` 是必需的：migratecheck / sync 的真库闸用同一个专用库、同一批表名，并行会互相删表。
func liveDB(t *testing.T) (*gorm.DB, string, context.Context) {
	t.Helper()
	engine := strings.ToLower(strings.TrimSpace(os.Getenv("NEXADMIN_VERIFY_ENGINE")))
	host := strings.TrimSpace(os.Getenv("NEXADMIN_VERIFY_HOST"))
	user := strings.TrimSpace(os.Getenv("NEXADMIN_VERIFY_USER"))
	name := strings.TrimSpace(os.Getenv("NEXADMIN_VERIFY_NAME"))
	if engine == "" || host == "" || user == "" || name == "" {
		t.Skip("未设置 NEXADMIN_VERIFY_ENGINE/HOST/USER/NAME，跳过真库别名测试")
	}
	if engine == "mariadb" {
		engine = "mysql"
	}
	port, err := strconv.Atoi(strings.TrimSpace(envOr("NEXADMIN_VERIFY_PORT", "")))
	if err != nil {
		port = 0 // 0 让 database.Open 用引擎默认端口
	}
	if _, err := regexp.MatchString(`^[a-z0-9_]*$`, name); err != nil {
		t.Fatalf("NEXADMIN_VERIFY_NAME 只允许 [a-z0-9_]：库名要进 DDL 标识符，%q", name)
	}
	db, err := database.Open(config.Database{
		Type:     engine,
		Host:     host,
		Port:     port,
		User:     user,
		Password: os.Getenv("NEXADMIN_VERIFY_PASSWORD"),
		Name:     name,
		NodeID:   1,
	})
	if err != nil {
		t.Fatalf("连库失败（确认这是空的专用库，不要指到有数据的库）: %v", err)
	}
	t.Cleanup(func() { _ = database.Close(db) })
	if err := idgen.Init(1); err != nil {
		t.Fatal(err)
	}
	return db, engine, tenant.With(context.Background(), idgen.ID(1))
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

// runBusinessMigrations 用交付的 SQL 原样建表（不是 AutoMigrate）——
// 被测的索引形状必须与线上一致，否则这条闸没有意义。
func runBusinessMigrations(t *testing.T, db *gorm.DB, engine string) {
	t.Helper()
	root := moduleRoot(t)
	dir := filepath.Join(root, "migrations", "business", engine)
	files, _ := filepath.Glob(filepath.Join(dir, "*.sql"))
	sort.Strings(files)
	if len(files) == 0 {
		t.Fatalf("%s 下没有 SQL 文件", dir)
	}
	// 先登记清理、再建表：中途 t.Fatalf 也不能把表留在专用库里，否则下一条测试
	// 会撞上「表已存在」，看起来像代码坏了。
	t.Cleanup(func() { dropBusinessTables(t, db) })
	dropBusinessTables(t, db)
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		text := stripLineComments(string(raw))
		for _, stmt := range strings.Split(text, ";") {
			stmt = strings.TrimSpace(stmt)
			if stmt == "" {
				continue
			}
			if err := db.Exec(stmt).Error; err != nil {
				t.Fatalf("%s: %v\n语句: %s", filepath.Base(f), err, oneLine(stmt))
			}
		}
	}
}

// dropBusinessTables 按外键友好的顺序删掉业务表；库是专用空库，删不掉只可能是名字变了。
func dropBusinessTables(t *testing.T, db *gorm.DB) {
	t.Helper()
	for _, tbl := range []string{"mail_sync_log", "mail_alias", "mail_app_password", "mailaccount", "maildomain"} {
		if err := db.Exec("DROP TABLE IF EXISTS " + tbl).Error; err != nil {
			t.Logf("清理 %s 失败: %v", tbl, err)
		}
	}
}

func stripLineComments(src string) string {
	src = strings.ReplaceAll(src, "\r\n", "\n")
	lines := strings.Split(src, "\n")
	for i, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), "--") {
			lines[i] = ""
		}
	}
	return strings.Join(lines, "\n")
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func moduleRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("找不到模块根目录（go.mod）")
		}
		dir = parent
	}
}

// 两个并发新增各推一份全量列表：没有行锁时后推的那份会少一项，
// 上游就此永久丢掉一个别名（本地台账却在，台账不再可信）。
func TestLiveConcurrentAddAliasKeepsBoth(t *testing.T) {
	db, engine, ctx := liveDB(t)
	runBusinessMigrations(t, db, engine)

	gw := &recordingGW{}
	s := NewService(db, WithLogger(zap.NewNop()))
	s.cfg = readyConfig()
	s.gw = gw

	// 实测：别名推送与账号更新都必须带 domainId，所以这行台账得是「已开通」的形状。
	acct := &Mailaccount{Email: "zhang@corp.example", UserID: idgen.ID(9001),
		Status: StatusEnabled, StalwartDomainID: "dom-live", StalwartAccountID: "acct-live"}
	if err := db.WithContext(ctx).Create(acct).Error; err != nil {
		t.Fatalf("插入测试账号失败: %v", err)
	}

	var wg sync.WaitGroup
	errs := make([]error, 2)
	alias := []string{"ops@corp.example", "legal@corp.example"}
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, errs[i] = s.AddAlias(ctx, acct.ID, alias[i])
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("AddAlias(%s) 失败: %v", alias[i], err)
		}
	}
	var rows []MailAlias
	if err := db.WithContext(ctx).Order("alias ASC").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("台账里应有 2 行，实际 %d 行", len(rows))
	}
	// 最后一次推送必须是全量两条**本地部分**：整表替换语义下，这决定上游最终状态。
	last := gw.last()
	if strings.Join(last, ",") != "legal,ops" {
		t.Fatalf("最后一次推送 = %v，期望两条本地部分都在（说明读-改-写被串行化了）", last)
	}
	// 别名路径绝不碰凭据：一次 SetCredential 就是把用户的邮箱口令换掉。
	if gw.credOps != 0 || gw.disables != 0 {
		t.Fatalf("别名变更不该动凭据: set=%d disable=%d", gw.credOps, gw.disables)
	}
}

// 唯一索引冲突 → 409，不是 500；跨账号占用同一个别名也是。
func TestLiveDuplicateAliasIsConflictNotInternal(t *testing.T) {
	db, engine, ctx := liveDB(t)
	runBusinessMigrations(t, db, engine)

	gw := &recordingGW{}
	s := NewService(db, WithLogger(zap.NewNop()))
	s.cfg = readyConfig()
	s.gw = gw

	a := &Mailaccount{Email: "a@corp.example", UserID: idgen.ID(9002), Status: StatusEnabled,
		StalwartDomainID: "dom-a", StalwartAccountID: "acct-a"}
	b := &Mailaccount{Email: "b@corp.example", UserID: idgen.ID(9003), Status: StatusEnabled,
		StalwartDomainID: "dom-b", StalwartAccountID: "acct-b"}
	for _, m := range []*Mailaccount{a, b} {
		if err := db.WithContext(ctx).Create(m).Error; err != nil {
			t.Fatalf("插入测试账号失败: %v", err)
		}
	}
	if _, err := s.AddAlias(ctx, a.ID, "shared@corp.example"); err != nil {
		t.Fatalf("首次新增应成功: %v", err)
	}
	// 同账号重复 → 409（在推送前就被台账查重挡住）
	if _, err := s.AddAlias(ctx, a.ID, "shared@corp.example"); err == nil {
		t.Fatal("同账号重复别名应被拒")
	}
	// 跨账号重复 → 也必须 409：唯一索引是 (tenant_id, alias)，不是 (account_id, alias)
	_, err := s.AddAlias(ctx, b.ID, "shared@corp.example")
	if err == nil {
		t.Fatal("跨账号占用同一别名应被拒")
	}
	var re *response.Error
	if !errors.As(err, &re) || re.Code != http.StatusConflict {
		t.Fatalf("重复别名应归为 409，得到 %T: %v", err, err)
	}
	// 第二次尝试不能把第一次的上游列表改掉（整数组替换：推了 [shared] 就是把它留在上游）
	if len(gw.calls) != 1 {
		t.Fatalf("SetAliases 调用 %d 次，期望只有首次那一次，实际 %v", len(gw.calls), gw.calls)
	}
}

// recordingGW 记录每次推送的全量列表（上游是整表替换，最终态就是最后一次）。
// 它必须实现真正的 Gateway 形状，否则这条真库闸测的就不是生产代码走的那条路。
var _ Gateway = (*recordingGW)(nil)

type recordingGW struct {
	mu       sync.Mutex
	calls    [][]string
	credOps  int // SetCredential 次数：别名路径一次都不该碰凭据
	disables int // DisableLogin 次数：同上
}

func (g *recordingGW) push(list []string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, append([]string(nil), list...))
}

func (g *recordingGW) last() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.calls) == 0 {
		return nil
	}
	return g.calls[len(g.calls)-1]
}

func (g *recordingGW) SetAliases(_ context.Context, domainID, accountID string, locals []string) error {
	// 实测每条别名都要带 domainId，且必须指明账号；缺一个上游就拒绝整次更新。
	if domainID == "" || accountID == "" {
		return errors.New("SetAliases 缺少 domainId/accountId")
	}
	for _, l := range locals {
		if strings.Contains(l, "@") {
			return errors.New("别名必须是本地部分: " + l)
		}
	}
	// 把上游调用拖慢一点：没有行锁时，两个事务必须在同一个窗口里各读一次台账才会互相覆盖。
	// 真上游（HTTP）本来就是几十毫秒，这不是人为加戏。
	time.Sleep(40 * time.Millisecond)
	g.push(locals)
	return nil
}

func (g *recordingGW) EnsureDomain(context.Context, string) (string, error) { return "dom", nil }

func (g *recordingGW) EnsureAccount(context.Context, string, string, string) (string, error) {
	return "acct", nil
}

func (g *recordingGW) SetCredential(_ context.Context, _, _, _ string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.credOps++
	return nil
}

func (g *recordingGW) DisableLogin(_ context.Context, _, _ string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.disables++
	return nil
}
