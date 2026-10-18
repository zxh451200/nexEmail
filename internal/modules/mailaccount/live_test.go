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
	"nexemail/core/secret"
	"nexemail/core/tenant"
	"nexemail/pkg/idgen"
)

// verifyNameRe 是库名白名单：name 会被拼进 DROP TABLE / CREATE TABLE 的标识符位置，
// 所以这条必须在连库之前真正判定。
// 早先写的是 `if _, err := regexp.MatchString(...); err != nil` —— 匹配结果被 `_` 丢弃、
// err 只在正则非法时才非 nil，于是白名单形同没生效（假闸）。
// MustCompile 让「模式本身写错」在进程启动时就炸，而不是变成一条永不触发的判断。
var verifyNameRe = regexp.MustCompile(`^[a-z0-9_]+$`)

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
	if !verifyNameRe.MatchString(name) {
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

// 真库执行闸：补全这条读路径是本包唯一一处手写条件（LOWER(col) LIKE ? OR LOWER(col) LIKE ? + LIMIT）。
// sqlmock 从不执行 SQL，所以「中文显示名能按关键词命中」「关键词里的通配符被丢掉后确实不再当通配符」
// 「这条语句在两个引擎里都语法合法」三件事只有连真库跑过才算证过。
func TestLiveRecipientsMatchKeyword(t *testing.T) {
	setupSecret(t)
	db, engine, ctx := liveDB(t)
	runBusinessMigrations(t, db, engine)

	s := NewService(db, WithLogger(zap.NewNop()))
	seed := func(email, name, status string, withCred bool) {
		t.Helper()
		m := &Mailaccount{Email: email, DisplayName: name, UserID: idgen.ID(9100), Status: status,
			StalwartDomainID: "dom-live", StalwartAccountID: "acct-" + email}
		if withCred {
			ct, err := secret.Encrypt("mailbox-" + email)
			if err != nil {
				t.Fatal(err)
			}
			m.CredCipher = ct
		}
		if err := db.WithContext(ctx).Create(m).Error; err != nil {
			t.Fatalf("种入 %s 失败: %v", email, err)
		}
	}
	seed("li@corp.example", "李晓玲", StatusEnabled, true)
	seed("wang@corp.example", "王芳", StatusEnabled, true)
	seed("off@corp.example", "已停用的", StatusDisabled, true)  // 停用：不该出现在补全里
	seed("bare@corp.example", "没开通的", StatusEnabled, false) // 没有凭据列：同样不该出现
	// 两行专门用来验 `_`：地址里带下划线，与「_ 被当成单字符通配符」的写法能区分开
	seed("song_y@corp.example", "宋有", StatusEnabled, true)
	seed("songXy@corp.example", "宋乙", StatusEnabled, true)

	emails := func(list []Recipient) string {
		var got []string
		for _, r := range list {
			got = append(got, r.Email)
		}
		return strings.Join(got, ",")
	}

	allList, err := s.Recipients(ctx, "", 0)
	if err != nil {
		t.Fatalf("空关键词就报错（多半是这条 SQL 在该引擎上跑不过）: %v", err)
	}
	all := emails(allList)
	for _, want := range []string{"li@corp.example", "wang@corp.example", "song_y@corp.example", "songXy@corp.example"} {
		if !strings.Contains(all, want) {
			t.Errorf("可用的 %s 没出现在补全里，实际 %q", want, all)
		}
	}
	for _, ban := range []string{"off@corp.example", "bare@corp.example"} {
		if strings.Contains(all, ban) {
			t.Errorf("%s 不该被列出来（停用或没有凭据），实际 %q", ban, all)
		}
	}
	if len(allList) != 4 {
		t.Fatalf("应正好返回 4 行可用邮箱，实际 %d: %q", len(allList), all)
	}

	// 关键词命中中文显示名：这一步同时验的是列真的是 utf8mb4（latin1 的库会在这里变成 1366 或查不到）。
	byName, err := s.Recipients(ctx, "晓玲", 0)
	if err != nil {
		t.Fatal(err)
	}
	if emails(byName) != "li@corp.example" {
		t.Fatalf("按中文显示名补全 = %q，期望只命中 li@corp.example（引擎 %s）", emails(byName), engine)
	}

	// 大小写折叠：地址是小写存的，用户会大写敲。
	byUpper, err := s.Recipients(ctx, "WANG", 0)
	if err != nil {
		t.Fatal(err)
	}
	if emails(byUpper) != "wang@corp.example" {
		t.Fatalf("按 WANG 补全 = %q，期望 wang@corp.example", emails(byUpper))
	}

	// 通配符必须失效：输入 "%" 洗成空串＝不带条件，结果仍只由 enabled+provisioned 决定，
	// 不会把停用/未开通的行放出来，也不会因为「像是全表查询」就多给。
	byWild, err := s.Recipients(ctx, "%", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(byWild) != 4 {
		t.Fatalf("关键词 %% 应当洗成空串（=不带条件、只按可用行过滤），却返回 %d 条: %q", len(byWild), emails(byWild))
	}
	// `_` 必须按字面处理：这里种两行 song_y@ 与 songXy@，关键词写 "song_y" 时
	// 洗过的词变成 "songy"，谁也匹配不上（宁可不命中，也好过把它当单字符通配符）；
	// 如果哪天有人把剥通配符去掉，这条会因为它命中 song_y@ 而变红。
	if v, err := s.Recipients(ctx, "song", 0); err != nil {
		t.Fatal(err)
	} else if len(v) != 2 {
		t.Fatalf("按 song 应命中两行（song_y 与 songXy），实际 %q", emails(v))
	}
	if v, err := s.Recipients(ctx, "song_y", 0); err != nil {
		t.Fatal(err)
	} else if len(v) != 0 {
		t.Fatalf("关键词里的 _ 没被丢掉，被当成通配符命中了 %q", emails(v))
	}

	limited, err := s.Recipients(ctx, "", 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(limited) != 1 {
		t.Fatalf("limit=1 却返回 %d 条", len(limited))
	}
}
