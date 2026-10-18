package jmap

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// 真机 spike：默认跳过，配好环境变量才跑。
//
//	NEXADMIN_MAIL_URL           Stalwart 地址，例如 https://mail.intranet
//	NEXADMIN_MAIL_SPIKE_ACCOUNT JMAP accountId（从 session 文档的 accounts 里取）
//	NEXADMIN_MAIL_SPIKE_CRED    该账号的凭据，形式是 `邮箱地址:口令`（实测数据面只认 Basic）
//
// 跑法：go test ./internal/mail/jmap/ -run TestSpike -v
// 字段形状与鉴权方式已在 0.16.26 实测（见 internal/mail/stalwart/admin.go 末尾的实测记录），
// 这条闸门的作用变成：升级 Stalwart 后确认这些事实仍然成立。
func TestSpikeAgainstRealStalwart(t *testing.T) {
	base := os.Getenv("NEXADMIN_MAIL_URL")
	accountID := os.Getenv("NEXADMIN_MAIL_SPIKE_ACCOUNT")
	cred := os.Getenv("NEXADMIN_MAIL_SPIKE_CRED")
	if base == "" || accountID == "" || cred == "" {
		t.Skip("未配置 NEXADMIN_MAIL_URL / NEXADMIN_MAIL_SPIKE_ACCOUNT / NEXADMIN_MAIL_SPIKE_CRED，跳过真机 spike")
	}

	hc := &http.Client{Timeout: 15 * time.Second}

	// 1. session 文档必须给全三个端点，且我们能读到能力上限。
	doc := fetchSession(t, hc, base, cred)
	for _, k := range []string{"apiUrl", "uploadUrl", "downloadUrl"} {
		if v, _ := doc[k].(string); v == "" {
			t.Fatalf("session 缺少 %s：代理无法改写取址", k)
		}
	}
	if caps, ok := doc["capabilities"].(map[string]any); ok {
		if core, ok := caps["urn:ietf:params:jmap:core"].(map[string]any); ok {
			t.Logf("上游 maxSizeUpload=%v maxCallsInRequest=%v", core["maxSizeUpload"], core["maxCallsInRequest"])
			if mb, ok := core["maxSizeUpload"].(float64); ok && mb > 0 && int64(mb) > 25<<20 {
				t.Logf("注意：上游允许 %v 字节，大于我们代理侧的 25MB 上限", mb)
			}
		}
	}

	// 2. 代理只认 base + path：与实现走同一条归一化，避免 spike 自己照上游 hostname 拨号。
	api := toTemplateOn(base, doc["apiUrl"])
	upload := toTemplateOn(base, doc["uploadUrl"])
	download := toTemplateOn(base, doc["downloadUrl"])
	if api == "" || upload == "" || download == "" {
		t.Fatalf("session 的端点模板无法归一化到 base：api=%q upload=%q download=%q", api, upload, download)
	}
	t.Logf("归一化后的端点：api=%s", api)

	// 3. 最小 JMAP 调用：Mailbox/query + Email/query，确认方法名与错误形状与规范一致。
	resp := jmapCall(t, hc, api, cred, map[string]any{
		"using": []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"},
		"methodCalls": []any{
			[]any{"Mailbox/query", map[string]any{"accountId": accountID, "limit": 5}, "a"},
			[]any{"Email/query", map[string]any{"accountId": accountID, "limit": 3}, "b"},
		},
	})
	if strings.Contains(resp, "unknownMethod") || strings.Contains(resp, "Unknown capability") {
		t.Fatalf("JMAP 方法面与规范不符：%s", truncate(resp))
	}
	// 只看方法名对不对不够：accountId 错、被拒鉴权都会以 MethodError 的形式**正常返回 200**，
	// 那时上面的检查全过，闸门却什么都没验到。所以错误响应本身要判红。
	if strings.Contains(resp, `"type":"error"`) || strings.Contains(strings.ToLower(resp), "notfound") {
		t.Fatalf("Mailbox/Email 查询其实失败了（多半是 SPIKE_ACCOUNT 不属于这把凭据）：%s", truncate(resp))
	}
	t.Logf("Mailbox/Email 查询通过：%s", truncate(resp))

	// 3. 数据面绝不能碰到管理面对象（这条走真实 ParseRequest 逻辑，由上面的信封代理保证）。
	//    这里直接问上游：用同一把凭据发 x:Domain/query，观察它是否要求更高的权限级别。
	xResp, xErr := tryCall(t, hc, api, cred, map[string]any{
		"using": []string{"urn:ietf:params:jmap:core", managementURN},
		"methodCalls": []any{
			[]any{"x:Domain/query", map[string]any{"accountId": accountID}, "a"},
		},
	})
	if xErr != nil {
		t.Logf("x:Domain/query 网络失败（可接受）：%v", xErr)
	} else if strings.Contains(xResp, `"list"`) {
		// 实测社区版 0.16.26 是拒绝的（普通邮箱拿不到 urn:stalwart:jmap 能力）。
		// 万一某个版本放开了，唯一的屏障就只剩代理侧 ParseRequest 的 x:/urn:stalwart 拒绝——
		// 这条必须让人看见，所以是 Errorf 而不是 Logf：升级后重新确认它。
		t.Errorf("普通邮箱凭据居然能读管理对象：x:Domain/query 返回了列表（%s）；"+
			"此时请复核 internal/mail/jmap/rewrite.go 的拒绝逻辑是否仍然生效", truncate(xResp))
	} else {
		t.Logf("x:Domain/query 被上游拒绝（符合实测预期）：%s", truncate(xResp))
	}

	// 4. blob 往返：上传 1MB 再下载，确认 uploadUrl/downloadUrl 模板展开可用。
	blob := strings.Repeat("a", 1<<20)
	upURL := Expand(strings.ReplaceAll(upload, "{accountId}", accountID), nil)
	req, err := http.NewRequest(http.MethodPost, upURL, strings.NewReader(blob))
	if err != nil {
		t.Fatalf("构造上传请求失败: %v", err)
	}
	req.Header.Set("Authorization", basicHeader(cred))
	req.Header.Set("Content-Type", "text/plain")
	res, err := hc.Do(req)
	if err != nil {
		t.Fatalf("上传失败: %v", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("上传状态 %d: %s", res.StatusCode, truncate(string(body)))
	}
	var uploaded struct {
		BlobID string `json:"blobId"`
		Size   int64  `json:"size"`
	}
	if err := json.Unmarshal(body, &uploaded); err != nil || uploaded.BlobID == "" {
		t.Fatalf("上传响应里没有 blobId: %s", truncate(string(body)))
	}
	t.Logf("blob 上传成功 blobId=%s size=%d", uploaded.BlobID, uploaded.Size)

	dlURL := Expand(download, map[string]string{
		"accountId": accountID, "blobId": uploaded.BlobID, "type": "text/plain", "name": "spike.txt",
	})
	dreq, _ := http.NewRequest(http.MethodGet, dlURL, nil)
	dreq.Header.Set("Authorization", basicHeader(cred))
	dres, err := hc.Do(dreq)
	if err != nil {
		t.Fatalf("下载失败（downloadUrl 模板 %q 展开后不可用）: %v", doc["downloadUrl"], err)
	}
	defer dres.Body.Close()
	got, _ := io.ReadAll(dres.Body)
	if string(got) != blob {
		t.Fatalf("blob 往返不一致：上传 %d 字节，下载 %d 字节", len(blob), len(got))
	}
	t.Log("blob 往返一致")

	// 4) 剩下的必须由人在目标网络里验的项（其余都在本地 0.16.26 上实测过了）。
	for _, item := range []string{
		"出站 25 端口真实可达性与 IP 段信誉（只有部署方能测）",
	} {
		t.Logf("仍未确认：%s", item)
	}
	t.Log("已实测：管理面走 /jmap/ 且 x: 形状、数据面只认 Basic、EmailSubmission 可用、" +
		"ManageSieve 只广播 OAUTHBEARER/XOAUTH2（邮箱口令登不进去）、社区版无反病毒集成、SCIM 是企业版专属")
}

func fetchSession(t *testing.T, hc *http.Client, base, cred string) map[string]any {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(base, "/")+SessionPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", basicHeader(cred))
	req.Header.Set("Accept", "application/json")
	res, err := hc.Do(req)
	if err != nil {
		t.Fatalf("取 session 失败: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("session 状态 %d", res.StatusCode)
	}
	var doc map[string]any
	if err := json.NewDecoder(res.Body).Decode(&doc); err != nil {
		t.Fatalf("session 不是 JSON: %v", err)
	}
	return doc
}

func jmapCall(t *testing.T, hc *http.Client, api, cred string, payload map[string]any) string {
	t.Helper()
	body, _ := json.Marshal(payload)
	req, err := http.NewRequest(http.MethodPost, api, strings.NewReader(string(body)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", basicHeader(cred))
	req.Header.Set("Content-Type", "application/json")
	res, err := hc.Do(req)
	if err != nil {
		t.Fatalf("JMAP 调用失败: %v", err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 400 {
		t.Fatalf("JMAP 状态 %d: %s", res.StatusCode, truncate(string(out)))
	}
	return string(out)
}

func tryCall(t *testing.T, hc *http.Client, api, cred string, payload map[string]any) (string, error) {
	t.Helper()
	body, _ := json.Marshal(payload)
	req, err := http.NewRequest(http.MethodPost, api, strings.NewReader(string(body)))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", basicHeader(cred))
	req.Header.Set("Content-Type", "application/json")
	res, err := hc.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	return string(out), nil
}

func truncate(s string) string {
	s = strings.ReplaceAll(strings.TrimSpace(s), "\n", " ")
	if len(s) > 400 {
		return s[:400] + "…"
	}
	return s
}
