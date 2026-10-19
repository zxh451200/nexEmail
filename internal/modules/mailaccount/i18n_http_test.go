package mailaccount

// HTTP 出口的本地化闸。
//
// 单测里过去只证到「服务层返回的 key 对、字典里有这句话」，
// 而**响应体里给人读的那一句到底有没有按请求语言渲染**这一环没人守——
// 恰恰是这一环能被悄悄打断：谁把某条拒绝写回
// `response.Conflict("error.conflict").WithMsg("中文")`，
// key 与字典都还在、单测全绿，但 `WithMsg` 会顶掉本地化（core/response 的 message()
// 见 Msg 非空直接用），英文会话的管理员就又收到中文了。这正是 2026-10-19 一次性
// 修掉的 26 处缺陷的形状，所以要有闸。
//
// 字典由本包的 TestMain（i18n_test.go）加载真文件，用的也是框架真实的
// middleware.I18n + response.Fail，不是测试自己仿的渲染路径。

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"nexemail/core/i18n"
	"nexemail/core/middleware"
	"nexemail/core/response"
)

// withMsgLines 返回「代码里（不含注释）出现 WithMsg( 」的行号，1 基。
// 逐字符扫是因为字符串里可能含 //（如 "http://x"），按第一个 // 直接切会把代码当注释丢掉。
func withMsgLines(src string) []int {
	hits := []int{}
	for i, line := range strings.Split(src, "\n") {
		code := strings.Builder{}
		inStr := false
		escaped := false
		for j := 0; j < len(line); j++ {
			ch := line[j]
			if inStr {
				if escaped {
					escaped = false
				} else if ch == '\\' {
					escaped = true
				} else if ch == '"' {
					inStr = false
				}
				code.WriteByte(ch)
				continue
			}
			if ch == '"' {
				inStr = true
				code.WriteByte(ch)
				continue
			}
			if ch == '/' && j+1 < len(line) && line[j+1] == '/' {
				break // 行尾注释，丢掉后半
			}
			code.WriteByte(ch)
		}
		if strings.Contains(code.String(), "WithMsg(") {
			hits = append(hits, i+1)
		}
	}
	return hits
}

func i18nProbeRouter(t *testing.T) *gin.Engine {
	t.Helper()
	b := i18n.Default()
	if b == nil {
		t.Fatal("语言包没加载（TestMain 应当装 config/locales），这道闸就没有意义")
	}
	gin.SetMode(gin.TestMode)
	e := gin.New()
	e.Use(middleware.I18n(b))
	e.GET("/probe/alias-taken", func(c *gin.Context) {
		response.Fail(c, response.Conflict("error.alias_taken"))
	})
	e.GET("/probe/with-detail", func(c *gin.Context) {
		// 带动态细节的那条走位置参数（框架是 fmt.Sprintf，不是 {{var}}）
		response.Fail(c, response.Unavailable("error.upstream_failed", "x:Account/set failed: 42"))
	})
	// 关键：这一条走**生产代码**（credential.go 的 deniedCredential），不是测试自己造的样本。
	// 只有绑到生产构造器上，「有人把这条写回 WithMsg」才会红；纯 fixture 只能证明渲染机制没坏。
	e.GET("/probe/production-denied", func(c *gin.Context) {
		response.Fail(c, deniedCredential())
	})
	return e
}

func probeMessage(t *testing.T, e *gin.Engine, path, acceptLanguage string) (string, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if acceptLanguage != "" {
		req.Header.Set("Accept-Language", acceptLanguage)
	}
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)
	var body response.Body
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s 响应不是信封形状：%s", path, w.Body.String())
	}
	return body.Message, w.Header().Get("Content-Language")
}

func TestHTTPErrorMessagesLocalizeByAcceptLanguage(t *testing.T) {
	e := i18nProbeRouter(t)

	zh, zhLang := probeMessage(t, e, "/probe/alias-taken", "zh-CN")
	if zh != "该别名已被占用" {
		t.Errorf("zh-CN 应拿到字典里那句中文，实际 %q（Content-Language=%q）", zh, zhLang)
	}
	en, enLang := probeMessage(t, e, "/probe/alias-taken", "en-US")
	if en != "That alias is already taken" {
		t.Errorf("en-US 应拿到英文文案，实际 %q（Content-Language=%q）——若有人写回 WithMsg(\"中文\") 就会红在这里", en, enLang)
	}
	if en == zh {
		t.Errorf("两种语言拿到同一句话，说明本地化没生效（zh=%q en=%q）", zh, en)
	}
	for _, raw := range []string{zh, en} {
		if strings.HasPrefix(raw, "error.") {
			t.Errorf("响应里漏出了裸 key：%q（字典缺这条，或 key 名改过没补文案）", raw)
		}
	}

	// 协商不上的语言必须落到默认语言，不能回空串或回 key
	fr, frLang := probeMessage(t, e, "/probe/alias-taken", "fr-FR")
	if fr != zh {
		t.Errorf("未提供的语言应回落到默认中文，实际 %q（Content-Language=%q）", fr, frLang)
	}

	// 带参数的文案：%s 必须真被填进去，否则运维看不到上游给的原因
	enDetail, _ := probeMessage(t, e, "/probe/with-detail", "en-US")
	if !strings.Contains(enDetail, "x:Account/set failed: 42") {
		t.Errorf("上游明细没填进响应：%q", enDetail)
	}
	if strings.Contains(enDetail, "%s") {
		t.Errorf("%%s 占位没被替换，参数没传：%q", enDetail)
	}
	zhDetail, _ := probeMessage(t, e, "/probe/with-detail", "zh-CN")
	if !strings.Contains(zhDetail, "邮件服务返回错误") || !strings.Contains(zhDetail, "x:Account/set failed: 42") {
		t.Errorf("中文侧的带参文案不对：%q", zhDetail)
	}

	// 生产构造器这条也要两种语言都对（deniedCredential 是凭据解析的统一拒绝，
	// 也是「不区分不存在/不属于你/已停用」那句，改坏它会同时影响越权与枚举面）
	prodZh, _ := probeMessage(t, e, "/probe/production-denied", "zh-CN")
	prodEn, _ := probeMessage(t, e, "/probe/production-denied", "en-US")
	if prodZh == prodEn || strings.HasPrefix(prodEn, "error.") || prodZh != "邮箱不存在、不属于当前用户或已停用" {
		t.Errorf("生产拒绝的本地化不对：zh=%q en=%q", prodZh, prodEn)
	}
}

// 生产代码里不许再出现 WithMsg：它顶掉本地化，正是这次修掉的缺陷形状。
// 扫描必须先剥注释——本仓的注释里就写着 `WithMsg("中文")` 作为反面教材，
// 不剥就会自己咬自己（这类"分类器没看过反例"的错本项目已经犯过几次）。
func TestNoWithMsgInProductionCode(t *testing.T) {
	for _, fixture := range []struct {
		name  string
		src   string
		count int
	}{
		{"代码里真用 WithMsg 必须算命中", "func f() error {\n\treturn response.Conflict(\"error.x\").WithMsg(\"中文\")\n}\n", 1},
		{"行注释里的 WithMsg 不算", "// 以前这里写 BadRequest(\"k\").WithMsg(\"中文\")\nfunc f() {}\n", 0},
		{"行尾注释里的不算", "x := 1 // WithMsg(\"中文\") 的旧写法\n", 0},
		{"字符串里含 // 的不能被误剥", `u := "http://x/y"; return response.Conflict("k").WithMsg("m")`, 1},
	} {
		got := len(withMsgLines(fixture.src))
		if got != fixture.count {
			t.Errorf("分类器在「%s」上判成 %d，应为 %d", fixture.name, got, fixture.count)
		}
	}

	dir := ".." + string(filepath.Separator) + ".." + string(filepath.Separator) + "modules"
	hits := []string{}
	for _, root := range []string{dir + "/mailaccount", dir + "/maildomain"} {
		entries, err := os.ReadDir(root)
		if err != nil {
			t.Fatalf("读不到 %s（闸本身失效，不许当通过）：%v", root, err)
		}
		for _, ent := range entries {
			name := ent.Name()
			if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
				continue
			}
			src, err := os.ReadFile(filepath.Join(root, name))
			if err != nil {
				t.Fatalf("读 %s 失败：%v", name, err)
			}
			for _, line := range withMsgLines(string(src)) {
				hits = append(hits, root+"/"+name+":"+strconv.Itoa(line))
			}
		}
	}
	if len(hits) > 0 {
		t.Fatalf("生产代码里又出现了 WithMsg（会顶掉 i18n，英文会话将收到中文），位置：%v", hits)
	}
}
