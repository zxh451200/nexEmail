package user

import (
	"encoding/json"
	"strings"
	"testing"
)

// 任务参数落库前不能含敏感字段：键名里不得出现 password / secret / token 等。
func TestExportParamsHaveNoSensitiveKeys(t *testing.T) {
	b, err := json.Marshal(exportParams{Keyword: "a", Status: "1", DeptID: "2", Gender: "1", CreatedFrom: "2026-01-01", CreatedTo: "2026-02-01", ActorID: 7, Super: true})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	for k := range m {
		for _, w := range []string{"password", "passwd", "secret", "token", "apikey", "api_key", "credential"} {
			if strings.Contains(strings.ToLower(k), w) {
				t.Errorf("param key %q looks sensitive", k)
			}
		}
	}
	if q := (exportParams{Keyword: "k", CreatedTo: "2026-02-01"}).query(); q.Keyword != "k" || q.CreatedTo != "2026-02-01" {
		t.Errorf("query() = %+v", q)
	}
}

func TestSyncLimitDefault(t *testing.T) {
	if syncLimitOf(0) != 5000 || syncLimitOf(-1) != 5000 || syncLimitOf(100) != 100 {
		t.Fatal("syncLimitOf")
	}
}
