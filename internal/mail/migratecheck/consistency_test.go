// Package migratecheck 校验业务迁移三份 SQL 的一致性，并在有真实数据库时把它们真执行一遍。
//
// 为什么要有这个包：go test 里用到的假上游（dnscheck 的注入 resolver、jmap 的 httptest）
// 从不执行 SQL；手写 DDL 的括号、列名、引擎语法差异会在「全绿」之后于线上炸 500。
package migratecheck

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var engines = []string{"mysql", "mariadb", "postgres"}

// moduleRoot 从包目录向上找 go.mod，保证 go test 的 CWD 无关。
func moduleRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 8; i++ {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Fatal("找不到 go.mod，无法定位 migrations/business")
	return ""
}

var (
	createRe = regexp.MustCompile(`(?is)^\s*CREATE\s+TABLE\s+` + "`?" + `(\w+)` + "`?")
	colRe    = regexp.MustCompile(`^\s*"?([a-zA-Z_]\w*)"?\s+[A-Za-z]`)
	alterRe  = regexp.MustCompile(`(?is)^\s*ALTER\s+TABLE\s+` + "`?" + `(\w+)` + "`?")
	addRe    = regexp.MustCompile(`(?is)\bADD\s+(?:COLUMN\s+)?` + "`?" + `([a-zA-Z_]\w*)` + "`?")
	indexRe  = regexp.MustCompile(`(?is)\bON\s+` + "`?" + `(\w+)` + "`?" + `\s*\(`)
)

// 这些不是列名，是约束/索引行，收集列时要跳过。
var notAColumn = map[string]bool{
	"PRIMARY": true, "UNIQUE": true, "KEY": true, "INDEX": true,
	"CONSTRAINT": true, "FOREIGN": true, "FULLTEXT": true, "SPATIAL": true,
}

// schema 是每个引擎解析出来的结构：表 -> 列集合。
type schema map[string]map[string]bool

// stripComments 去掉 -- 行注释，避免注释里的词被当成语句。
func stripComments(text string) string {
	lines := strings.Split(text, "\n")
	for i, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), "--") {
			lines[i] = ""
		}
	}
	return strings.Join(lines, "\n")
}

// parseColumns 从 CREATE TABLE 语句体里取列名（跳过约束与索引行）。
func parseColumns(stmt string) map[string]bool {
	cols := map[string]bool{}
	body := stmt
	if i := strings.Index(stmt, "("); i >= 0 {
		body = stmt[i+1:]
	}
	if i := strings.LastIndex(body, ")"); i >= 0 {
		body = body[:i]
	}
	for _, line := range strings.Split(body, ",") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if notAColumn[strings.ToUpper(strings.Fields(line)[0])] {
			continue
		}
		if m := colRe.FindStringSubmatch(line); m != nil {
			cols[strings.ToLower(m[1])] = true
		}
	}
	return cols
}

// parse 按语句（以 ; 结尾）解析，而不是按行：
// MySQL/MariaDB 的 ALTER 是一条多列、靠换行续写，Postgres 是逐条一句，
// 按行解析会把前者漏掉，出现过「mock 全绿、上线缺列」的假象。
func parse(t *testing.T, root, engine string) schema {
	t.Helper()
	dir := filepath.Join(root, "migrations", "business", engine)
	files, err := filepath.Glob(filepath.Join(dir, "*.sql"))
	if err != nil || len(files) == 0 {
		t.Fatalf("%s: migrations/business/%s 里没有 SQL 文件（%v）", engine, engine, err)
	}
	sort.Strings(files)
	out := schema{}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("%s: 读 %s 失败: %v", engine, f, err)
		}
		base := filepath.Base(f)
		text := stripComments(strings.ReplaceAll(string(raw), "\r\n", "\n"))
		for _, stmt := range strings.Split(text, ";") {
			stmt = strings.TrimSpace(stmt)
			if stmt == "" {
				continue
			}
			up := strings.ToUpper(stmt)
			switch {
			case strings.HasPrefix(up, "CREATE TABLE"):
				m := createRe.FindStringSubmatch(stmt)
				if m == nil {
					t.Errorf("%s/%s: CREATE TABLE 解析不出表名: %s", engine, base, oneLine(stmt))
					continue
				}
				table := strings.ToLower(m[1])
				cols := parseColumns(stmt)
				if len(cols) == 0 {
					t.Errorf("%s/%s: 表 %s 没解析出任何列", engine, base, table)
				}
				out[table] = cols
			case strings.HasPrefix(up, "ALTER TABLE"):
				m := alterRe.FindStringSubmatch(stmt)
				if m == nil {
					continue
				}
				table := strings.ToLower(m[1])
				if out[table] == nil {
					out[table] = map[string]bool{}
				}
				for _, a := range addRe.FindAllStringSubmatch(stmt, -1) {
					name := strings.ToLower(a[1])
					if notAColumn[strings.ToUpper(name)] {
						continue
					}
					out[table][name] = true
				}
			case strings.HasPrefix(up, "CREATE INDEX") || strings.HasPrefix(up, "CREATE UNIQUE INDEX"):
				m := indexRe.FindStringSubmatch(stmt)
				if m == nil {
					continue
				}
				table := strings.ToLower(m[1])
				if out[table] == nil {
					t.Errorf("%s/%s: 给不存在的表建索引: %s", engine, base, oneLine(stmt))
				}
			}
		}
	}
	return out
}

func oneLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// TestEnginesAgree 不需要数据库：三份引擎必须给出同一套表与列。
// 少一列的引擎会在该引擎上线时以 500 暴露，所以这条要常开。
func TestEnginesAgree(t *testing.T) {
	root := moduleRoot(t)
	got := map[string]schema{}
	for _, e := range engines {
		got[e] = parse(t, root, e)
	}
	for _, e := range engines {
		if len(got[e]) == 0 {
			t.Fatalf("%s 没解析出任何表", e)
		}
	}
	base := got["mysql"]
	for _, e := range engines[1:] {
		for table, cols := range base {
			other, ok := got[e][table]
			if !ok {
				t.Errorf("%s 缺表 %s（mysql 有）", e, table)
				continue
			}
			for c := range cols {
				if !other[c] {
					t.Errorf("%s 表 %s 缺列 %s（mysql 有）", e, table, c)
				}
			}
			for c := range other {
				if !cols[c] {
					t.Errorf("%s 表 %s 多出列 %s（mysql 没有）", e, table, c)
				}
			}
		}
		for table := range got[e] {
			if _, ok := base[table]; !ok {
				t.Errorf("%s 表 %s 在 mysql 里不存在", e, table)
			}
		}
	}
	tables := make([]string, 0, len(base))
	for tb := range base {
		tables = append(tables, tb)
	}
	sort.Strings(tables)
	if !t.Failed() {
		t.Logf("三引擎一致，共 %d 张表: %s", len(tables), strings.Join(tables, ", "))
	}
}

// TestBusinessTablesUseMailPrefix 业务表不许占用 sys_/plg_ 前缀，也不能撞框架表名。
func TestBusinessTablesUseMailPrefix(t *testing.T) {
	root := moduleRoot(t)
	for _, e := range engines {
		for table := range parse(t, root, e) {
			if strings.HasPrefix(table, "sys_") || strings.HasPrefix(table, "plg_") {
				t.Errorf("%s: 业务表 %s 不该用 sys_/plg_ 前缀", e, table)
			}
			if !strings.HasPrefix(table, "mail") {
				t.Errorf("%s: 业务表 %s 应以 mail 开头，避免与将来其它业务模块撞名", e, table)
			}
		}
	}
}

// TestNoDMLInMigrations 迁移里只许建结构；出厂数据走 Seeder。
// 这条会真的读文件内容，把 INSERT/UPDATE/DELETE 抓出来（列名里的 updated_at 不算）。
func TestNoDMLInMigrations(t *testing.T) {
	root := moduleRoot(t)
	dml := regexp.MustCompile(`(?i)^\s*(INSERT|UPDATE|DELETE)\s`)
	for _, e := range engines {
		files, _ := filepath.Glob(filepath.Join(root, "migrations", "business", e, "*.sql"))
		for _, f := range files {
			raw, _ := os.ReadFile(f)
			for i, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
				if strings.HasPrefix(strings.TrimSpace(line), "--") {
					continue
				}
				if dml.MatchString(line) {
					t.Errorf("%s:%d 迁移里写了 DML: %s", filepath.Base(f), i+1, strings.TrimSpace(line))
				}
			}
		}
	}
}
