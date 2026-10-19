package jmap

// 真上游 · 真代理的端到端闸。
//
// 这条闸存在的理由只有一句话：`spike_test.go` 打的是上游，`handlers_test.go` 打的是假上游，
// 而客户端（web/src/pages/mail/）真正依赖的那条通路——**正文部件的 blob 必须能穿过我们的代理下载回来**——
// 两边都没覆盖过。2026-10-19 阅读区的取法整个换掉了（`bodyValues` 在这台服务器上恒空，
// 只能按部件 `blobId` 下载），换的就是这条通路：代理的 downloadUrl 改写、同主机校验、
// Content-Type 透传任何一环不对，界面上就是「点开信没有正文」，而单测全绿。
//
// 跑法（和 spike 同一组环境变量）：
//
//	NEXADMIN_MAIL_URL=http://127.0.0.1:8080 \
//	NEXADMIN_MAIL_SPIKE_ACCOUNT=b \
//	NEXADMIN_MAIL_SPIKE_CRED='spike@probe.test:<口令>' \
//	go test ./internal/mail/jmap/ -run TestLiveProxy -v
//
// 加 NEXADMIN_MAIL_SPIKE_SEND=1 才跑投递那一段（会真的尝试投一封给本域不存在的地址，只产生退信）。
// 没配环境变量就整条 skip——skip 不等于通过。口令只从环境读，绝不写进日志、错误串或断言文本。

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"nexemail/core/auth"
	"nexemail/pkg/idgen"
)

// liveResolver 只认一个 accountId，别的都判归属不成立——
// 这既满足正常转发，也让「拿别人的 accountId 打代理」这一段能验真路由。
type liveResolver struct {
	account string
	cred    string
	pw      string
}

func (r liveResolver) CredentialFor(_ context.Context, userID int64, accountID string) (string, error) {
	if userID != 7 || accountID != r.account {
		return "", errors.New("credential not owned by this user")
	}
	return r.cred, nil
}

type liveEnv struct {
	t    *testing.T
	e    *gin.Engine
	acct string
	pw   string
}

func setupLive(t *testing.T) *liveEnv {
	t.Helper()
	base := os.Getenv("NEXADMIN_MAIL_URL")
	acct := os.Getenv("NEXADMIN_MAIL_SPIKE_ACCOUNT")
	cred := os.Getenv("NEXADMIN_MAIL_SPIKE_CRED")
	if base == "" || acct == "" || cred == "" {
		t.Skip("未配置 NEXADMIN_MAIL_URL / _SPIKE_ACCOUNT / _SPIKE_CRED：这条要一台正常模式的真实例（skip ≠ 通过）")
	}
	i := strings.IndexByte(cred, ':')
	if i <= 0 {
		t.Skip("NEXADMIN_MAIL_SPIKE_CRED 必须是 `邮箱地址:口令`")
	}
	gin.SetMode(gin.TestMode)
	e := gin.New()
	px := NewProxy(base, liveResolver{account: acct, cred: cred, pw: cred[i+1:]}, Options{
		Timeout: 20 * time.Second,
		MaxCall: 4 << 20,
		MaxBlob: 8 << 20,
	})
	h := NewHandler(px, zap.NewNop())
	r := e.Group("/api/v1", func(c *gin.Context) {
		auth.SetClaims(c, &auth.Claims{UserID: idgen.ID(7), TenantID: idgen.ID(1), Super: true})
		c.Next()
	})
	// 与 internal/modules/mail/module.go 一致的四条路由（不含 Perm/限流，那两个另有闸）
	r.GET("/mail/session", h.Session)
	r.POST("/mail/jmap", h.Call)
	r.POST("/mail/blob/:accountId", h.Upload)
	r.GET("/mail/blob/:accountId/:blobId", h.Download)
	return &liveEnv{t: t, e: e, acct: acct, pw: cred[i+1:]}
}

// call 走 POST /mail/jmap，返回 methodResponses 第一个方法响应的 args。
func (lv *liveEnv) call(payload string) map[string]any {
	lv.t.Helper()
	req := httptest.NewRequest("POST", "/api/v1/mail/jmap", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	lv.e.ServeHTTP(w, req)
	lv.noLeak(w.Body.Bytes())
	if w.Code != 200 {
		lv.t.Fatalf("代理回 HTTP %d：%s", w.Code, truncate(w.Body.String()))
	}
	var env map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		lv.t.Fatalf("代理回的不是 JSON（HTTP %d）：%s", w.Code, truncate(w.Body.String()))
	}
	first := spikeList(env["methodResponses"])
	if len(first) == 0 {
		lv.t.Fatalf("响应里没有 methodResponses：%s", truncate(w.Body.String()))
	}
	entry := spikeList(first[0])
	if len(entry) < 2 {
		lv.t.Fatalf("方法响应不是 [name, args, ref] 三元组：%s", truncate(w.Body.String()))
	}
	return spikeMap(entry[1])
}

func (lv *liveEnv) jmap(calls string) map[string]any {
	return lv.call(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":` + calls + `}`)
}

func (lv *liveEnv) raw(path, method string, body []byte, contentType string) (int, []byte, string) {
	lv.t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, path, rdr)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	w := httptest.NewRecorder()
	lv.e.ServeHTTP(w, req)
	lv.noLeak(w.Body.Bytes())
	return w.Code, w.Body.Bytes(), w.Header().Get("Content-Type")
}

// 凭据外泄是这条链上最贵的一类错误：代理把上游响应原样回显，
// 一旦哪里把口令抄进来，浏览器就拿到了邮箱口令。
func (lv *liveEnv) noLeak(b []byte) {
	lv.t.Helper()
	if lv.pw != "" && bytes.Contains(b, []byte(lv.pw)) {
		lv.t.Fatalf("响应里出现了邮箱口令（长度 %d）——代理把凭据漏给了浏览器", len(lv.pw))
	}
}

// 建一封邮件并把 id 记进清理台账
func (lv *liveEnv) create(alias, objJSON string, created *[]string) string {
	args := lv.jmap(`[["Email/set",{"accountId":"` + lv.acct + `","create":{"` + alias + `":` + objJSON + `}},"c"]]`)
	if nc := spikeMap(args["notCreated"]); len(nc) > 0 {
		lv.t.Fatalf("Email/set.create 被拒：%s", spikeJSON(nc))
	}
	c := spikeMap(spikeMap(args["created"])[alias])
	id := spikeStr(c["id"])
	if id == "" {
		lv.t.Fatalf("created 里没有 id：%s", spikeJSON(args))
	}
	*created = append(*created, id)
	return id
}

func TestLiveProxy(t *testing.T) {
	lv := setupLive(t)
	var created []string
	t.Cleanup(func() {
		if len(created) == 0 {
			return
		}
		// 注意外层这对括号：methodCalls 的每个元素必须是 [method, args, ref] 数组，
		// 少一层就会变成 ["Email/set",{…},"x"] —— 上游直接 HTTP 400 notRequest 回显整个请求体。
		q := `[["Email/set",{"accountId":"` + lv.acct + `","destroy":[`
		for n, id := range created {
			if n > 0 {
				q += ","
			}
			q += `"` + id + `"`
		}
		lv.jmap(q + `]},"x"]]`)
	})

	marker := "穿过代理取回的正文-" + time.Now().UTC().Format("150405")

	t.Run("session：三个端点被改写成本站路径，私有能力与推送都下去", func(t *testing.T) {
		code, body, _ := lv.raw("/api/v1/mail/session?accountId="+lv.acct, "GET", nil, "")
		if code != 200 {
			t.Fatalf("session HTTP %d：%s", code, truncate(string(body)))
		}
		var env struct {
			Code int            `json:"code"`
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(body, &env); err != nil {
			t.Fatalf("session 不是 JSON：%s", truncate(string(body)))
		}
		if env.Code != 0 {
			t.Fatalf("session 业务码不是 0：%s", truncate(string(body)))
		}
		// 这里不能只比常量（拿代码里的常量比代码里的常量＝永不失败）。要判的是性质：
		// 交给浏览器的三个模板必须是**本站相对路径**，一个字符都不能带上游的主机——
		// 浏览器拿着上游绝对地址去请求，凭据就等于交出去了。
		for _, k := range []string{"apiUrl", "uploadUrl", "downloadUrl"} {
			got := spikeStr(env.Data[k])
			if got == "" {
				t.Errorf("session 里 %s 是空的", k)
				continue
			}
			if strings.Contains(got, "://") {
				t.Errorf("session 的 %s 还是绝对地址：%q —— 浏览器会绕过代理直接找上游", k, got)
			}
			if !strings.HasPrefix(got, "/") {
				t.Errorf("session 的 %s 不是站内路径：%q", k, got)
			}
		}
		if got := spikeStr(env.Data["downloadUrl"]); !strings.Contains(got, "/mail/blob") {
			t.Errorf("downloadUrl 没指向代理的 blob 路由（实得 %q）—— 阅读区按部件取正文就是这条路", got)
		}
		for _, drop := range []string{"eventSourceUrl", "webSocketUrl", "authenticationUrl", "refreshUrl"} {
			if _, ok := env.Data[drop]; ok {
				t.Errorf("session 里还留着 %s（一期不做推送，留着就是让上游去访问请求里给的地址）", drop)
			}
		}
		if strings.Contains(string(body), "urn:stalwart:") {
			t.Error("session 里还带着 urn:stalwart: 私有能力名")
		}
	})

	t.Run("正文：客户端那份 subParts 载荷建得出正文，部件 blobId 能穿过代理下载", func(t *testing.T) {
		obj := `{"mailboxIds":{"d":true},"subject":"live-` + marker + `","sentAt":"` + time.Now().UTC().Format(time.RFC3339) +
			`","to":[{"email":"a11-nonexistent@probe.test"}],"keywords":{"\\Seen":false},` +
			`"bodyStructure":{"type":"multipart/alternative","subParts":[{"partId":"alt-text","type":"text/plain"},{"partId":"alt-html","type":"text/html"}]},` +
			`"bodyValues":{"alt-text":{"value":"` + marker + ` 纯文本"},"alt-html":{"value":"<p>` + marker + ` html</p>"}}}`
		id := lv.create("c1", obj, &created)

		args := lv.jmap(`[["Email/get",{"accountId":"` + lv.acct + `","ids":["` + id + `"],"fetchBodyValues":true,"maxBodyValueBytes":2097152,` +
			`"properties":["id","size","blobId","textBody","htmlBody","bodyValues","preview","bodyStructure"]},"g"]]`)
		e := spikeMap(spikeList(args["list"])[0])
		if spikeInt(e["size"]) < 500 {
			t.Fatalf("size=%v 落在「空 multipart」的实测区间：正文没进去", e["size"])
		}
		if bv := spikeMap(e["bodyValues"]); len(bv) != 0 {
			t.Errorf("这台服务器给了 bodyValues（实测恒空）：%s —— 客户端的取法要重看", spikeJSON(bv))
		}
		tv := spikeList(e["textBody"])
		if len(tv) == 0 {
			t.Fatalf("textBody 是空的：%s", spikeJSON(e["textBody"]))
		}
		part := spikeMap(tv[0])
		partBlob := spikeStr(part["blobId"])
		if partBlob == "" {
			t.Fatalf("部件没有 blobId：%s —— 阅读区就没有任何取正文的办法", spikeJSON(part))
		}
		if !strings.Contains(spikeStr(e["preview"]), marker) {
			t.Errorf("preview 里没有正文前缀（列表摘要的数据源）：%q", spikeStr(e["preview"]))
		}

		// 这一段是本次真正的新覆盖：代理的 blob 下载路由取部件正文
		code, body, ctype := lv.raw("/api/v1/mail/blob/"+lv.acct+"/"+partBlob+"?type=text%2Fplain&name=body", "GET", nil, "")
		if code != 200 {
			t.Fatalf("代理下载部件回 HTTP %d：%s", code, truncate(string(body)))
		}
		if !strings.Contains(string(body), marker) {
			t.Errorf("穿过代理取回的部件正文里没有写入的文本：%s", truncate(string(body)))
		}
		if !strings.Contains(strings.ToLower(ctype), "text/plain") {
			t.Errorf("部件的 Content-Type 没透传（实得 %q）—— 解码要按它选字符集", ctype)
		}

		// 整封 MIME 也应当能取回（导出 .eml 那类需求走这条）
		msgBlob := spikeStr(e["blobId"])
		if msgBlob == "" {
			t.Fatal("Email/get 没给消息级 blobId")
		}
		code2, body2, _ := lv.raw("/api/v1/mail/blob/"+lv.acct+"/"+msgBlob+"?type=application%2Foctet-stream&name=msg.eml", "GET", nil, "")
		if code2 != 200 || !strings.Contains(string(body2), "Content-Type: multipart/alternative") {
			t.Errorf("整封 MIME 取回不对（HTTP %d）：%s", code2, truncate(string(body2)))
		}
	})

	t.Run("附件：上传与下载都过代理，字节要逐字相同", func(t *testing.T) {
		payload := []byte("LIVE-PROXY-ATTACH-" + marker)
		code, body, _ := lv.raw("/api/v1/mail/blob/"+lv.acct+"?type=application%2Foctet-stream&name=note.bin", "POST", payload, "application/octet-stream")
		if code != 200 {
			t.Fatalf("代理上传回 HTTP %d：%s", code, truncate(string(body)))
		}
		var up map[string]any
		if err := json.Unmarshal(body, &up); err != nil {
			t.Fatalf("上传响应不是 JSON：%s", truncate(string(body)))
		}
		blob := spikeStr(up["blobId"])
		if blob == "" {
			t.Fatalf("上传没拿到 blobId：%s", truncate(string(body)))
		}

		obj := `{"mailboxIds":{"d":true},"subject":"live-attach-` + marker + `","sentAt":"` + time.Now().UTC().Format(time.RFC3339) +
			`","to":[{"email":"a11-nonexistent@probe.test"}],` +
			`"bodyStructure":{"type":"multipart/mixed","subParts":[` +
			`{"type":"text/plain","partId":"tp1"},` +
			`{"type":"application/octet-stream","blobId":"` + blob + `","size":` + itoa(len(payload)) + `,"name":"note.bin","disposition":"attachment"}]},` +
			`"bodyValues":{"tp1":{"value":"` + marker + ` 正文"}}}`
		id := lv.create("c2", obj, &created)
		args := lv.jmap(`[["Email/get",{"accountId":"` + lv.acct + `","ids":["` + id + `"],"properties":["attachments","textBody"]},"g"]]`)
		e := spikeMap(spikeList(args["list"])[0])
		atts := spikeList(e["attachments"])
		if len(atts) == 0 {
			t.Fatalf("附件没进 attachments：%s", spikeJSON(e["attachments"]))
		}
		att := spikeMap(atts[0])
		code2, body2, _ := lv.raw("/api/v1/mail/blob/"+lv.acct+"/"+spikeStr(att["blobId"])+"?type=application%2Foctet-stream&name=note.bin", "GET", nil, "")
		if code2 != 200 || !bytes.Equal(body2, payload) {
			t.Errorf("穿过代理取回的附件字节不对（HTTP %d）：%s", code2, truncate(string(body2)))
		}
		// 正文不能被附件挤掉
		tv := spikeList(e["textBody"])
		code3, body3, _ := lv.raw("/api/v1/mail/blob/"+lv.acct+"/"+spikeStr(spikeMap(tv[0])["blobId"])+"?type=text%2Fplain&name=b", "GET", nil, "")
		if code3 != 200 || !strings.Contains(string(body3), marker) {
			t.Errorf("带附件时正文取不回（HTTP %d）：%s", code3, truncate(string(body3)))
		}
	})

	t.Run("旧形状 parts: 穿过代理仍然是空身体（代理不替服务器圆场）", func(t *testing.T) {
		obj := `{"mailboxIds":{"d":true},"subject":"live-oldshape-` + marker + `","sentAt":"` + time.Now().UTC().Format(time.RFC3339) +
			`","bodyStructure":{"type":"multipart/alternative","parts":[{"partId":"tp1","type":"text/plain"}]},` +
			`"bodyValues":{"tp1":{"value":"` + marker + ` 这段不该出现"}}}`
		id := lv.create("c3", obj, &created)
		args := lv.jmap(`[["Email/get",{"accountId":"` + lv.acct + `","ids":["` + id + `"],"properties":["size","blobId","textBody"]},"g"]]`)
		e := spikeMap(spikeList(args["list"])[0])
		if spikeInt(e["size"]) > 500 {
			t.Errorf("parts: 写法这次居然有正文（size=%v）——服务器改了行为，客户端的 subParts 判定要重看", e["size"])
		}
		if len(spikeList(e["textBody"])) != 0 {
			t.Errorf("parts: 写法这次给了部件（实测是被静默丢弃）：%s", spikeJSON(e["textBody"]))
		}
	})

	t.Run("越权与私有方法：真实路由上仍然是 403", func(t *testing.T) {
		req := httptest.NewRequest("POST", "/api/v1/mail/jmap", strings.NewReader(
			`{"using":["urn:ietf:params:jmap:core"],"methodCalls":[["x:Domain/query",{"accountId":"#all"},"q"]]}`))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		lv.e.ServeHTTP(w, req)
		lv.noLeak(w.Body.Bytes())
		if w.Code != 403 {
			t.Errorf("管理面对象穿过代理了：HTTP %d %s", w.Code, truncate(w.Body.String()))
		}

		req2 := httptest.NewRequest("POST", "/api/v1/mail/jmap", strings.NewReader(
			`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:push"],"methodCalls":[["PushSubscription/set",{"accountId":"`+lv.acct+`"},"p"]]}`))
		req2.Header.Set("Content-Type", "application/json")
		w2 := httptest.NewRecorder()
		lv.e.ServeHTTP(w2, req2)
		if w2.Code != 403 {
			t.Errorf("推送订阅穿过代理了：HTTP %d %s", w2.Code, truncate(w2.Body.String()))
		}

		// 别人的 accountId：归属不成立就不该有第二次上游请求
		req3 := httptest.NewRequest("POST", "/api/v1/mail/jmap", strings.NewReader(
			`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail"],"methodCalls":[["Mailbox/get",{"accountId":"someone-else"},"m"]]}`))
		req3.Header.Set("Content-Type", "application/json")
		w3 := httptest.NewRecorder()
		lv.e.ServeHTTP(w3, req3)
		if w3.Code != 403 {
			t.Errorf("替别人转发了一次 Mailbox/get：HTTP %d %s", w3.Code, truncate(w3.Body.String()))
		}

		// blob 同理：换个 accountId 就要被拦住
		code, _, _ := lv.raw("/api/v1/mail/blob/someone-else/someblob?type=text%2Fplain&name=x", "GET", nil, "")
		if code != 403 {
			t.Errorf("别人的 blob 也代取了：HTTP %d", code)
		}
	})

	if os.Getenv("NEXADMIN_MAIL_SPIKE_SEND") != "1" {
		t.Log("跳过投递那一段：给 NEXADMIN_MAIL_SPIKE_SEND=1 才跑（它会真的尝试投一封信）。跳过 ≠ 通过")
		return
	}
	t.Run("发送：提交→自己搬草稿→读投递状态，全部过代理", func(t *testing.T) {
		id := lv.create("c4", `{"mailboxIds":{"d":true},"subject":"live-send-`+marker+`","sentAt":"`+time.Now().UTC().Format(time.RFC3339)+
			`","to":[{"email":"a11-nonexistent@probe.test"}],`+
			`"bodyStructure":{"type":"text/plain","partId":"tp1"},"bodyValues":{"tp1":{"value":"`+marker+`"}}}`, &created)

		ids := lv.call(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission"],` +
			`"methodCalls":[["Identity/get",{"accountId":"` + lv.acct + `","ids":null,"properties":["id","email"]},"i"]]}`)
		identity := spikeMap(spikeList(ids["list"])[0])
		identityID := spikeStr(identity["id"])
		if identityID == "" {
			t.Fatal("这台实例没有可用身份")
		}

		sub := lv.call(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission"],` +
			`"methodCalls":[["EmailSubmission/set",{"accountId":"` + lv.acct + `","create":{"s1":{"identityId":"` + identityID + `","emailId":"` + id + `"}}},"s"]]}`)
		if nc := spikeMap(sub["notCreated"]); len(nc) > 0 {
			t.Fatalf("不带级联字段的提交被拒（客户端已不发级联，这里红就是上游改了）：%s", spikeJSON(nc))
		}
		subID := spikeStr(spikeMap(spikeMap(sub["created"])["s1"])["id"])
		if subID == "" {
			t.Fatalf("created 里没有提交 id：%s", spikeJSON(sub))
		}

		moved := lv.jmap(`[["Email/set",{"accountId":"` + lv.acct + `","update":{"` + id + `":{"mailboxIds":{"e":true}}}},"m"]]`)
		if _, ok := spikeMap(moved["updated"])[id]; !ok {
			t.Fatalf("搬进已发送失败（这一步是客户端自己补的）：%s", spikeJSON(moved))
		}
		after := lv.jmap(`[["Email/get",{"accountId":"` + lv.acct + `","ids":["` + id + `"],"properties":["mailboxIds"]},"g"]]`)
		mb := spikeMap(spikeMap(spikeList(after["list"])[0])["mailboxIds"])
		if mb["d"] == true || mb["e"] != true {
			t.Errorf("草稿没真的搬走：%s", spikeJSON(mb))
		}

		st := lv.call(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission"],` +
			`"methodCalls":[["EmailSubmission/get",{"accountId":"` + lv.acct + `","ids":["` + subID + `"],"properties":["id","undoStatus","deliveryStatus"]},"d"]]}`)
		entry := spikeMap(spikeList(st["list"])[0])
		ds := spikeMap(entry["deliveryStatus"])
		if len(ds) == 0 {
			t.Fatalf("穿过代理读不回 deliveryStatus：%s —— 那发件人又看不见退信了", spikeJSON(entry))
		}
		for rcpt, v := range ds {
			item := spikeMap(v)
			if strings.EqualFold(spikeStr(item["delivered"]), "no") && spikeStr(item["smtpReply"]) == "" {
				t.Errorf("%s 判成没送到却没有 smtpReply：%s", rcpt, spikeJSON(item))
			}
		}
	})
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
