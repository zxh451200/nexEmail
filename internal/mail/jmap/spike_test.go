package jmap

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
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

	// ===== 5. 协议形状闸门（2026-10-19 在真实 Stalwart 0.16.26 上逐条探针实测出来的事实）。
	//
	// 这批断言存在的唯一理由：它们哪天变了，界面上是「所有信都显示未读」「点了没反应」这种**静默故障**，
	// 单元测全绿也照样坏，只有对真机重跑才看得见。所以每条都写成「事实变了就红」，
	// 不写成「我们代码恰好还能跑」。
	//
	// 这台机器验不了的两件事要先探出来（见 A0）：索引坏 → Email/query 恒 serverUnavailable；
	// 卡在 bootstrap → 没有邮件地址、建不出 Identity。相关用例一律 Skipf 并写清「这是没跑，不是过了」。
	s := &spike{hc: hc, api: api, download: download, cred: cred, accountID: accountID}
	s.queryOK, s.queryWhy = s.probeIndex(t)
	s.hasIdentity, s.identityWhy = s.probeIdentities(t)
	t.Cleanup(func() { s.cleanup(t) })
	t.Logf("环境判定：Email/query 可用=%v（%s）；Identity/get 有身份=%v（%s）。"+
		"下面任何 SKIP 都是「这台实例验不了」，不是通过", s.queryOK, s.queryWhy, s.hasIdentity, s.identityWhy)

	t.Run("A1 Email/query 参数类型：position 要整数、calculateTotal 要布尔", func(t *testing.T) {
		// 字符串 position：实测会被拒。整数 position：实测通过。
		badPos := s.rejectsBadArg(t, map[string]any{"accountId": s.accountID, "position": "0"})
		switch {
		case !badPos.rejected:
			t.Errorf("字符串 position=\"0\" 居然没被拒（形状 %s）：上游已不再要求 i32，"+
				"前端 web/src/pages/mail/jmap.ts 发整数仍安全，但这条实测事实变了，需要人复核后更新注释与闸门", badPos.shape)
		case strings.Contains(badPos.shape, "invalidArguments"):
			if !strings.Contains(badPos.message, "expected i32") {
				t.Errorf("字符串 position 被拒了，但文案里没有 expected i32（实测形状 invalidArguments: invalid type: string \"0\", expected i32）：%s",
					truncate(badPos.message))
			}
		default:
			t.Logf("字符串 position 仍然是拒绝，但这个版本在请求层就拒（%s），方法级 i32 文案看不到：%s",
				badPos.shape, truncate(badPos.message))
		}
		okPos := s.rejectsBadArg(t, map[string]any{"accountId": s.accountID, "position": 0})
		if okPos.rejected {
			t.Errorf("整数 position=0 被当成坏参数拒了（%s）：%s —— 列表页会直接空白", okPos.shape, truncate(okPos.message))
		} else if s.queryOK && okPos.shape != spikeShapeAccepted {
			t.Errorf("索引正常，整数 position=0 却没拿到成功的查询（%s）：%s", okPos.shape, truncate(okPos.message))
		} else if !s.queryOK {
			t.Logf("整数 position=0 没有被当成坏参数（参数校验在索引之前，这半条判到了）；"+
				"但这台实例索引坏了，「真的返回列表」那半条未判定：形状 %s", okPos.shape)
		}

		badTotal := s.rejectsBadArg(t, map[string]any{"accountId": s.accountID, "calculateTotal": "total"})
		switch {
		case !badTotal.rejected:
			t.Errorf("规范里的枚举字符串 calculateTotal=\"total\" 居然没被拒（形状 %s）：与实测「必须布尔」不符", badTotal.shape)
		case strings.Contains(badTotal.shape, "invalidArguments"):
			if !strings.Contains(badTotal.message, `expected a boolean`) {
				t.Errorf("calculateTotal=\"total\" 被拒了，但文案里没有 expected a boolean：%s", truncate(badTotal.message))
			}
		default:
			t.Logf("calculateTotal=\"total\" 仍被拒绝，走的是 %s：%s", badTotal.shape, truncate(badTotal.message))
		}
		okTotal := s.rejectsBadArg(t, map[string]any{"accountId": s.accountID, "calculateTotal": true})
		if okTotal.rejected {
			t.Errorf("布尔 calculateTotal=true 被当成坏参数拒了（%s）：%s —— 分页总数拿不到", okTotal.shape, truncate(okTotal.message))
		} else if s.queryOK && okTotal.shape != spikeShapeAccepted {
			t.Errorf("索引正常，布尔 calculateTotal=true 却没拿到成功的查询（%s）：%s", okTotal.shape, truncate(okTotal.message))
		}
	})

	t.Run("A2 Email/query 筛选条件名：不认的名字必须判 unsupportedFilter，认的必须放行", func(t *testing.T) {
		home := s.homeMailbox(t)
		// 实测不认的：发了就整条 query 没结果（方法层 unsupportedFilter，description 就是那个名字）。
		bad := []struct {
			name string
			val  any
		}{
			{"unseen", true},
			{"flagged", true},
			{"attached", true},
			{"isUnread", true},
			{"keywords", spikeKWSeen},
			{"NOT", map[string]any{"inMailbox": home}},
		}
		calls := make([]any, 0, len(bad))
		for _, b := range bad {
			calls = append(calls, []any{"Email/query",
				map[string]any{"accountId": s.accountID, "filter": map[string]any{b.name: b.val}, "limit": 3}, b.name})
		}
		_, raw, ms := s.call(t, spikeMailUsing, calls)
		for _, b := range bad {
			m, ok := spikeFind(ms, b.name)
			if !ok {
				t.Errorf("响应里没有别名 %q 的那一条：%s", b.name, truncate(raw))
				continue
			}
			if !m.isError {
				t.Errorf("筛选条件名 %q 现在被接受了：实测它是 unsupportedFilter，前端因此只能用 notKeyword/hasAttachment 写法；"+
					"上游若开始认它，取法可以简化，但要人确认语义（响应 %s）", b.name, m.brief())
				continue
			}
			if m.typ != "unsupportedFilter" {
				t.Errorf("筛选条件名 %q 的错误类型是 %q（%s），不是实测的 unsupportedFilter：%s", b.name, m.typ, truncate(m.desc), m.brief())
				continue
			}
			if m.desc != b.name {
				t.Errorf("筛选条件名 %q 判成了 unsupportedFilter，但 description 是 %q（实测就是名字本身）", b.name, m.desc)
			}
		}

		// 实测认的：不得以 unsupportedFilter 被拒（「只看未读」= notKeyword:"\\Seen"、附件 = hasAttachment 全靠这几条）。
		good := []struct {
			name string
			val  any
		}{
			{"notKeyword", spikeKWSeen},
			{"hasKeyword", spikeKWSeen},
			{"hasAttachment", true},
			{"allInThreadHaveKeyword", spikeKWSeen},
		}
		calls = calls[:0]
		for _, g := range good {
			calls = append(calls, []any{"Email/query",
				map[string]any{"accountId": s.accountID, "filter": map[string]any{g.name: g.val}, "limit": 3}, g.name})
		}
		_, raw, ms = s.call(t, spikeMailUsing, calls)
		for _, g := range good {
			m, ok := spikeFind(ms, g.name)
			if !ok {
				t.Errorf("响应里没有别名 %q 的那一条：%s", g.name, truncate(raw))
				continue
			}
			if m.isError && m.typ == "unsupportedFilter" {
				t.Errorf("筛选条件名 %q 被判成 unsupportedFilter：前端「只看未读 / 只看有附件 / 按关键字筛」全靠它，"+
					"这条一改界面筛子全废（响应 %s）", g.name, m.brief())
				continue
			}
			if m.isError && s.queryOK {
				t.Errorf("索引正常时合法筛选条件 %q 仍报错 %q：%s", g.name, m.typ, truncate(m.desc))
				continue
			}
			if m.isError {
				t.Logf("%q 过了参数校验（不是 unsupportedFilter，这半条判到了）；但这台实例索引坏了，"+
					"「真的能按它筛出结果」那半条未判定：%s", g.name, m.typ)
			}
		}
	})

	t.Run("A3 keywords 写语义：整表写出后读回的标记集合恰好等于期望", func(t *testing.T) {
		home := s.homeMailbox(t)
		// 自查：本项目吃过「字面量被转义吃掉、测试全绿但在测另一个东西」的亏，所以把关键字面量的真相打印出来。
		t.Logf("字面量自查：已读标记 = %q（%d 字节，首字节 %d 即单反斜杠），上线编码为 %s；"+
			"读回侧同名形式 = %q（web/src/pages/mail/keywords.ts 的 hasKeyword 两种都认）",
			spikeKWSeen, len(spikeKWSeen), spikeKWSeen[0],
			spikeJSON(map[string]any{spikeKWSeen: true}), spikeKWSeenStored)

		// 底表：已读 + 标星都为真。
		id := s.createEmail(t, "kwseed", map[string]any{
			"mailboxIds": map[string]any{home: true},
			"subject":    s.subject("kw-seed"),
			"keywords":   map[string]any{spikeKWSeen: true, spikeKWFlagged: true},
		})
		seed := s.getEmail(t, id, []string{"id", "keywords"})
		if got := spikeTrueKeywords(seed["keywords"]); !spikeSameSet(got, []string{spikeKWSeen, spikeKWFlagged}) {
			t.Fatalf("底表就没写对（闸门前提不成立）：期望 {\\Seen,\\Flagged} 的真值集合，实际读回 %s（原始键名 %s）",
				spikeJSON(got), spikeJSON(seed["keywords"]))
		}

		// 客户端策略：读底表 → 算出**完整目标表** → 整表发出，被删掉的键**显式发 false**。
		// 断言只写到「读回的集合恰好等于期望」这一层：这条不变式在「整体替换」与「增量合并」两种语义下都成立，
		// 反过来断言「发半张表会抹掉别的键」等于把厂商偏差当契约，上游哪天回归 RFC 就会误红。
		want := map[string]any{spikeKWSeen: true, spikeKWFlagged: false, spikeKWKeep: false}
		m := s.emailSet(t, map[string]any{"update": map[string]any{id: map[string]any{"keywords": want}}})
		if m.isError {
			t.Fatalf("写完整关键字表时方法层报错 %s：%s", m.typ, truncate(m.desc))
		}
		if !m.hasIn("updated", id) {
			t.Errorf("写完整关键字表没落到对象上：updated=%s，notUpdated=%s",
				spikeJSON(m.payload["updated"]), spikeJSON(m.payload["notUpdated"]))
		}
		e := s.getEmail(t, id, []string{"id", "keywords"})
		got := spikeTrueKeywords(e["keywords"])
		if !spikeSameSet(got, []string{spikeKWSeen}) {
			t.Errorf("按「完整表 + 显式 false」写入后，读回的真值标记集合应当恰好是 {\\Seen}，实际是 %s（原始键名 %s）："+
				"界面表现会是已读/标星判定与用户点的不是同一个东西", spikeJSON(got), spikeJSON(e["keywords"]))
		}
		// 服务器实际用的键名形式（\Seen 读回 $seen）是有价值的信息，但不是断言：
		// 读侧 keywords.ts 两种名字都认，所以哪天回归 \Seen 形式也不算故障。
		t.Logf("服务器实际用的键名形式（信息，不是断言）：写入 %s → 读回 %s", spikeJSON(want), spikeJSON(e["keywords"]))

		// 再走一次多标记的完整表：确认「一次写多个 + 显式删一个」后集合仍然精确相等。
		id2 := s.createEmail(t, "kwmany", map[string]any{
			"mailboxIds": map[string]any{home: true},
			"subject":    s.subject("kw-many"),
			"keywords": map[string]any{
				spikeKWSeen: true, spikeKWFlagged: true, spikeKWAnswered: true, spikeKWForwarded: true, spikeKWKeep: true,
			},
		})
		e2 := s.getEmail(t, id2, []string{"id", "keywords"})
		t.Logf("多标记写入用的键名 %s → 读回的键名 %s（\\Xxx 与 $xxx 是否同一个标记，看这里）",
			spikeJSON([]string{spikeKWSeen, spikeKWFlagged, spikeKWAnswered, spikeKWForwarded, spikeKWKeep}),
			spikeJSON(e2["keywords"]))
		if got2 := spikeTrueKeywords(e2["keywords"]); !spikeSameSet(got2,
			[]string{spikeKWSeen, spikeKWFlagged, spikeKWAnswered, spikeKWForwarded, spikeKWKeep}) {
			t.Errorf("一次写 5 个标记后读回的真值集合与期望不精确相等：期望 5 个（\\Seen \\Flagged \\Answered \\Forwarded %s），实际 %s",
				spikeKWKeep, spikeJSON(got2))
		}
	})

	t.Run("A4 移动邮件：只有 Email/set.mailboxIds 真的移走", func(t *testing.T) {
		src := s.createMailbox(t, "move-src")
		dst := s.createMailbox(t, "move-dst")
		id := s.createEmail(t, "move", map[string]any{
			"mailboxIds": map[string]any{src: true},
			"subject":    s.subject("move"),
		})
		before := s.getEmail(t, id, []string{"id", "mailboxIds"})
		if got := spikeTrueKeys(before["mailboxIds"]); !spikeSameSet(got, []string{src}) {
			t.Fatalf("前提不成立：新建的邮件应当只在 %s，实际在 %s", src, spikeJSON(got))
		}
		m := s.emailSet(t, map[string]any{"update": map[string]any{id: map[string]any{"mailboxIds": map[string]any{dst: true}}}})
		if m.isError {
			t.Fatalf("Email/set 改 mailboxIds 时方法层报错 %s：%s", m.typ, truncate(m.desc))
		}
		if !m.hasIn("updated", id) {
			t.Errorf("移动没写成功：updated=%s，notUpdated=%s —— 界面会停在原邮箱但 toast 已弹「已移动」",
				spikeJSON(m.payload["updated"]), spikeJSON(m.payload["notUpdated"]))
		}
		after := s.getEmail(t, id, []string{"id", "mailboxIds"})
		if got := spikeTrueKeys(after["mailboxIds"]); !spikeSameSet(got, []string{dst}) {
			t.Errorf("移动后 mailboxIds 应当**恰好只有**目标邮箱 %s，实际 %s（原邮箱没被换掉 = 邮件还在原地）", dst, spikeJSON(got))
		}

		// 留证据、不判红：Mailbox/set 的**顶层** updateEmails 实测被完全忽略并回 ok。
		// 我们的代码已经不用它了（移动一律走上面的 Email/set），所以这条只记录形状。
		mm := s.call1(t, spikeMailUsing, "Mailbox/set", map[string]any{
			"accountId":    s.accountID,
			"updateEmails": map[string]any{"addEmails": map[string]any{id: []string{src}}},
		}, "ue")
		probe := s.getEmail(t, id, []string{"id", "mailboxIds"})
		t.Logf("Mailbox/set 顶层 updateEmails 的形状证据（故意只 Logf：代码已不用它）：响应=%s；oldState==newState=%v；"+
			"邮件 mailboxIds 是否因此变化=%v",
			mm.brief(), !mm.isError && mm.str("oldState") == mm.str("newState"),
			spikeJSON(spikeTrueKeys(probe["mailboxIds"])) != spikeJSON(spikeTrueKeys(after["mailboxIds"])))
	})

	t.Run("A5 ifInState 冲突是方法层 stateMismatch，不是对象级 notUpdated", func(t *testing.T) {
		id := s.createEmail(t, "state", map[string]any{
			"mailboxIds": map[string]any{s.homeMailbox(t): true},
			"subject":    s.subject("state"),
		})
		// 先读**当前** state，否则拿一个凭空的脏字符串去试，测到的是参数校验而不是乐观并发。
		cur := s.emailState(t, id)
		fresh := s.emailSetIfInState(t, cur, id, map[string]any{"keywords": map[string]any{spikeKWSeen: true}})
		if fresh.isError {
			t.Fatalf("用刚读到的 state %q 写应当成功，实际方法层报 %s：%s（前提不成立，冲突形状无从判定）",
				cur, fresh.typ, truncate(fresh.desc))
		}
		if !fresh.hasIn("updated", id) {
			t.Fatalf("用刚读到的 state 写没落到对象上：%s", fresh.brief())
		}
		// 同一个 state 现在确定过期了。
		stale := s.emailSetIfInState(t, cur, id, map[string]any{"keywords": map[string]any{spikeKWSeen: true, spikeKWKeep: true}})
		if !stale.isError {
			t.Errorf("过期的 ifInState 没有回方法层 error，而是回了成功响应：%s —— 前端把冲突当写成功，"+
				"用户的编辑会被静默覆盖", stale.brief())
			return
		}
		if stale.typ != "stateMismatch" {
			t.Errorf("过期 ifInState 的方法层错误类型是 %q，不是实测的 stateMismatch：%s", stale.typ, truncate(stale.desc))
		}
		if v, ok := stale.payload["notUpdated"]; ok {
			t.Errorf("冲突是方法层 error 却还带了对象级 notUpdated=%s：与实测形状不符（前端两套判定会打架）", spikeJSON(v))
		}
	})

	t.Run("A6 一次 Email/set 里 create/update/destroy 各自记账（部分成功）", func(t *testing.T) {
		home := s.homeMailbox(t)
		fid := s.createEmail(t, "partial", map[string]any{
			"mailboxIds": map[string]any{home: true},
			"subject":    s.subject("partial"),
		})
		bogus := "zzzzzzspikenotexist"
		m := s.call1(t, spikeMailUsing, "Email/set", map[string]any{
			"accountId": s.accountID,
			"create": map[string]any{
				"good": map[string]any{"mailboxIds": map[string]any{home: true}, "subject": s.subject("partial-good")},
				"bad":  map[string]any{"mailboxIds": map[string]any{"zzspikenosuchmailbox": true}, "subject": s.subject("partial-bad")},
			},
			"update":  map[string]any{fid: map[string]any{"keywords": map[string]any{spikeKWSeen: true}}},
			"destroy": []string{bogus},
		}, "set")
		if m.isError {
			t.Errorf("部分成功时方法层应当照旧是成功响应，实际是 error %s：%s —— 前端会把整批写成失败", m.typ, truncate(m.desc))
			return
		}
		if created := m.mapAt("created"); !m.hasIn("created", "good") {
			t.Errorf("created 里没有 good（四类键应当并存）：created=%s，notCreated=%s", spikeJSON(created), spikeJSON(m.payload["notCreated"]))
		} else if v, ok := created["good"].(map[string]any); ok {
			if realID, _ := v["id"].(string); realID != "" {
				s.track(realID) // 这条成功的必须删掉，别留垃圾
			}
		}
		if !m.hasIn("notCreated", "bad") {
			t.Errorf("引用不存在邮箱的 create 没有进 notCreated（应当与 created 并存）：notCreated=%s", spikeJSON(m.payload["notCreated"]))
		}
		if !m.hasIn("updated", fid) {
			t.Errorf("好的 update 没有进 updated（部分成功不该连坐）：updated=%s，notUpdated=%s",
				spikeJSON(m.payload["updated"]), spikeJSON(m.payload["notUpdated"]))
		}
		nd, present := m.payload["notDestroyed"]
		if !present {
			t.Errorf("destroy 一个不存在的 id 却完全没有 notDestroyed：四类键应当并存（%s）", m.brief())
			return
		}
		if arr, isList := nd.([]any); isList {
			t.Errorf("notDestroyed 是 id 数组 %s，实测是**对象** {id:{type:\"notFound\"}}：前端按对象读会当成没有失败", spikeJSON(arr))
			return
		}
		obj, isObj := nd.(map[string]any)
		if !isObj {
			t.Errorf("notDestroyed 既不是对象也不是数组：%s", spikeJSON(nd))
			return
		}
		if len(obj) != 1 {
			t.Errorf("notDestroyed 应当只有一条（我们只 destroy 了一个 id），实际 %d 条：%s", len(obj), spikeJSON(obj))
		}
		for k, v := range obj {
			inner, ok := v.(map[string]any)
			if !ok {
				t.Errorf("notDestroyed[%s] 的值不是对象（实测 {\"type\":\"notFound\"}），而是 %s", k, spikeJSON(v))
				continue
			}
			if t2, _ := inner["type"].(string); t2 != "notFound" {
				t.Errorf("notDestroyed[%s].type = %q，不是实测的 notFound", k, t2)
			}
			if k != bogus {
				t.Logf("notDestroyed 的键是 %q，我们发出去的是 %q：这台服务器会**改写**乱写的 id，"+
					"所以判定只能按「目标 id 有没有出现在成功键里」，不能按失败键等于我们发的 id（实测记录如此）", k, bogus)
			}
		}
	})

	t.Run("A7 created 值是对象、updated 成功值是 null（判定按键在不在、不按真值）", func(t *testing.T) {
		home := s.homeMailbox(t)
		c := s.call1(t, spikeMailUsing, "Email/set", map[string]any{
			"accountId": s.accountID,
			"create":    map[string]any{"cc": map[string]any{"mailboxIds": map[string]any{home: true}, "subject": s.subject("shape")}},
		}, "cre")
		if c.isError {
			t.Fatalf("create 失败：%s %s", c.typ, truncate(c.desc))
		}
		created := c.mapAt("created")
		v, ok := created["cc"]
		if !ok {
			t.Fatalf("created 里没有别名 cc：%s", c.brief())
		}
		obj, isObj := v.(map[string]any)
		if !isObj {
			t.Errorf("created 的值不是对象而是 %s：前端 createdIdOf 要从对象里取 id，形状一变就把每次成功读成失败", spikeJSON(v))
		} else {
			realID, _ := obj["id"].(string)
			if realID == "" {
				t.Errorf("created 的值是对象但没有 id 字段：%s", spikeJSON(v))
			} else {
				s.track(realID)
				// updated 的键要用真实 id，顺手判掉。
				u := s.emailSet(t, map[string]any{"update": map[string]any{realID: map[string]any{
					"keywords": map[string]any{spikeKWSeen: true}}}})
				upd, present := u.payload["updated"]
				if !present {
					t.Errorf("update 成功却没有 updated 键：%s", u.brief())
					return
				}
				updObj, isMap := upd.(map[string]any)
				if !isMap {
					t.Errorf("updated 不是对象而是 %s", spikeJSON(upd))
					return
				}
				uv, hasKey := updObj[realID]
				if !hasKey {
					t.Errorf("updated 里没有这个 id（键必须出现才算写成功）：%s", spikeJSON(upd))
					return
				}
				if uv != nil {
					t.Errorf("updated 成功时应当是 null（实测 updated:{id:null}），实际是 %s："+
						"前端判定「按键在不在、不按真值」，值语义一变会把成功判成失败或反之", spikeJSON(uv))
				}
			}
		}
	})

	t.Run("A8 级联参数引用不存在的对象时被静默忽略（级联不可信）", func(t *testing.T) {
		id := s.createEmail(t, "cascade", map[string]any{
			"mailboxIds": map[string]any{s.homeMailbox(t): true},
			"subject":    s.subject("cascade"),
		})
		m := s.emailSet(t, map[string]any{
			"update":                    map[string]any{id: map[string]any{"keywords": map[string]any{spikeKWSeen: true}}},
			"onStateChangeDestroyEmail": []string{"#spikenosuchalias", "zzspikenosuchid"},
		})
		if m.isError {
			t.Errorf("带不存在级联引用的 Email/set 应当照样成功（实测静默忽略），实际方法层报 %s：%s", m.typ, truncate(m.desc))
			return
		}
		if !m.hasIn("updated", id) {
			t.Errorf("主对象因为级联引用无效而没写成（updated 应当仍然有它，实测是静默忽略）：updated=%s，notUpdated=%s",
				spikeJSON(m.payload["updated"]), spikeJSON(m.payload["notUpdated"]))
			return
		}
		for _, k := range []string{"notCreated", "notUpdated", "notDestroyed"} {
			if val, present := m.payload[k]; present && !spikeEmpty(val) {
				t.Errorf("级联引用不存在的对象时，响应里出现了错误记录 %s=%s：与实测的「静默忽略」不符。"+
					"前端不能依赖级联做清理，这条一旦变成有记录就要重看发信/删除路径", k, spikeJSON(val))
			}
		}
		e := s.getEmail(t, id, []string{"id", "keywords"})
		if !spikeHasKeyword(e["keywords"], spikeKWSeen) {
			t.Errorf("级联探针里主对象的写入没生效（读回没有已读标记）：%s", spikeJSON(e["keywords"]))
		}
		t.Logf("级联探针响应（静默忽略的证据）：%s", m.brief())
	})

	t.Run("A9 Email/get fetchBodyValues + 正常正值必须读回正文", func(t *testing.T) {
		home := s.homeMailbox(t)
		// 用前端 buildDraftCreate/partList 的原样形状：parts 里带 blobId: partId。
		feID := s.createEmail(t, "bodyfe", s.draftObj(home, s.subject("body-frontend"), true))
		// 参照组：同样的正文，只把 blobId 去掉（规范里 partId 才是指向 bodyValues 的引用）。
		rfcID := s.createEmail(t, "bodyrfc", s.draftObj(home, s.subject("body-partid-only"), false))
		maxBytes := 1 << 20
		fe := s.getBody(t, feID, maxBytes)
		rfc := s.getBody(t, rfcID, maxBytes)
		feVal, rfcVal := spikeFirstBodyValue(fe), spikeFirstBodyValue(rfc)
		t.Logf("读回形状：blobId=partId 写法 bodyValues=%s（%d 项）、textBody %d 项、htmlBody %d 项；"+
			"partId-only 写法 bodyValues=%s（%d 项）、textBody %d 项",
			truncate(spikeJSON(fe["bodyValues"])), len(spikeMap(fe["bodyValues"])), spikeLen(fe["textBody"]), spikeLen(fe["htmlBody"]),
			truncate(spikeJSON(rfc["bodyValues"])), len(spikeMap(rfc["bodyValues"])), spikeLen(rfc["textBody"]))
		s.logMIME(t, fe, "blobId=partId 写法")
		s.logMIME(t, rfc, "partId-only 写法")

		if feVal != "" {
			t.Logf("正文读回非空（断言通过）：%d 字节", len(feVal))
			return
		}
		if !s.queryOK || !s.hasIdentity {
			t.Skipf("这台实例验不了这条：Email/query 恒 %s（它自己的日志是 Account ID must be specified before other filters，"+
				"索引/解析链坏），Identity/get %s（bootstrap 模式没有邮件地址），正文与发信链路在这台上整条不可判定。"+
				"**跳过 ≠ 通过**：这条在索引正常、身份可用的服务器上仍然一次都没判定过（参照组 partId-only 读回的正文是 %q）。",
				s.queryWhy, s.identityWhy, truncate(rfcVal))
			return
		}
		t.Errorf("索引正常、身份可用，fetchBodyValues:true + maxBodyValueBytes=%d 仍读回空正文："+
			"bodyValues=%s，textBody %d 项，htmlBody %d 项，size=%v。第一个怀疑对象是 web/src/pages/mail/jmap.ts 的 partList 里那行 "+
			"`blobId: partId`（JMAP 规范里 blobId 指的是真 blob，不是 partId）；"+
			"同批参照组（去掉 blobId、只留 partId）读回的正文是 %q：%s",
			maxBytes, spikeJSON(fe["bodyValues"]), spikeLen(fe["textBody"]), spikeLen(fe["htmlBody"]), fe["size"],
			truncate(rfcVal),
			map[bool]string{
				true:  "参照组有正文而我们的写法没有 ⇒ 基本可以定死是 blobId: partId 这一行，改掉它",
				false: "两组都空 ⇒ 不是 partList 的问题，是这台服务器把 bodyValues 写丢了，查 create 侧",
			}[rfcVal != ""])
	})

	t.Run("A10 发信链路形状（EmailSubmission/set）", func(t *testing.T) {
		if !s.hasIdentity {
			t.Skipf("这台实例卡在 bootstrap 模式，唯一账号没有邮件地址 → Identity/get %s，"+
				"发信链路整条跑不通。**跳过 ≠ 通过**：created.submission 是对象、undoStatus=pending 这些形状在这台上没判定过。",
				s.identityWhy)
			return
		}
		if os.Getenv("NEXADMIN_MAIL_SPIKE_SEND") == "" {
			t.Skip("身份可用，但这条会把邮件真的投递出去（实测 queue.authenticated-message-queued → delivery 250），" +
				"闸门默认不投信：需要时设 NEXADMIN_MAIL_SPIKE_SEND=1 再跑。**跳过 ≠ 通过**。")
			return
		}
		home := s.homeMailbox(t)
		ids := s.call1(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, "Identity/get",
			map[string]any{"accountId": s.accountID, "properties": []string{"id", "email", "name"}}, "ids")
		if ids.isError {
			t.Fatalf("Identity/get 报错 %s：%s", ids.typ, truncate(ids.desc))
		}
		list, _ := ids.payload["list"].([]any)
		if len(list) == 0 {
			t.Fatalf("探测说有身份，这里却空了（前提不成立）：%s", ids.brief())
		}
		first, _ := list[0].(map[string]any)
		identityID, _ := first["id"].(string)
		if identityID == "" {
			t.Fatalf("Identity 里没有 id：%s", spikeJSON(first))
		}
		// #别名 只在**同一个请求里**的上一条 set 之后有效（JMAP 的结果引用规则），
		// 所以草稿与提交必须一批发；实测 create.emailId:"#别名" 可用。
		_, raw, ms := s.call(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, []any{
			[]any{"Email/set", map[string]any{
				"accountId": s.accountID,
				"create":    map[string]any{"send": s.draftObj(home, s.subject("submission"), true)},
			}, "draft"},
			[]any{"EmailSubmission/set", map[string]any{
				"accountId": s.accountID,
				"create":    map[string]any{"submission": map[string]any{"identityId": identityID, "emailId": "#send"}},
			}, "sub"},
		})
		draftRes, ok1 := spikeFind(ms, "draft")
		sub, ok2 := spikeFind(ms, "sub")
		if !ok1 || !ok2 {
			t.Fatalf("两批方法响应没解析出来：%s", truncate(raw))
		}
		if draftID, _ := draftRes.mapAt("created")["send"].(map[string]any); draftID != nil {
			if id, _ := draftID["id"].(string); id != "" {
				s.track(id) // 草稿也要收掉（没有配 onSuccessDestroyEmail，这里自己删）
			}
		}
		if draftRes.isError {
			t.Fatalf("草稿都建不出来（Email/set %s：%s）", draftRes.typ, truncate(draftRes.desc))
		}
		if sub.isError {
			t.Fatalf("EmailSubmission/set 方法层报错 %s：%s", sub.typ, truncate(sub.desc))
		}
		if sub.hasIn("notCreated", "submission") {
			t.Errorf("发信没成：notCreated=%s", spikeJSON(sub.payload["notCreated"]))
			return
		}
		v, ok := sub.mapAt("created")["submission"]
		if !ok {
			t.Errorf("created 里没有 submission：%s", sub.brief())
			return
		}
		o, isObj := v.(map[string]any)
		if !isObj {
			t.Errorf("created.submission 不是对象而是 %s：前端要从里面取 id/undoStatus", spikeJSON(v))
			return
		}
		if sid, _ := o["id"].(string); sid != "" {
			s.trackSubmission(sid)
		} else {
			t.Errorf("created.submission 没有 id 字段：%s", spikeJSON(v))
		}
		if st, _ := o["undoStatus"].(string); st != "pending" {
			t.Errorf("created.submission.undoStatus = %q，实测是 pending（前端据此显示「可撤销」）：%s", st, spikeJSON(v))
		}
	})

	// 4) 剩下的必须由人在目标网络里验的项（其余都在本地 0.16.26 上实测过了）。
	for _, item := range []string{
		"出站 25 端口真实可达性与 IP 段信誉（只有部署方能测）",
		fmt.Sprintf("A9 正文读回（fetchBodyValues + partList 的 blobId: partId 是否可疑）——需要一台索引正常的服务器；本机判定=%v", s.queryOK),
		fmt.Sprintf("A10 发信链路与发信后的级联/筛选匹配名——需要一台已完成初始化、有邮件地址的服务器；本机身份=%v", s.hasIdentity),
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

// ---------- 协议形状闸门的公共件（只在真机 spike 里用） ----------

const (
	spikeCoreURN       = "urn:ietf:params:jmap:core"
	spikeMailURN       = "urn:ietf:params:jmap:mail"
	spikeSubmitURN     = "urn:ietf:params:jmap:submission"
	spikeShapeAccepted = "accepted"
	spikeShapeBadArgs  = "invalidArguments"

	// 关键字面量：Go 源码里必须写两遍反斜杠，落库/上线才是单个反斜杠。
	// A3 会把 len()/首字节/上线编码打印出来自查——本项目吃过「转义被吃掉、测试全绿但在测另一个东西」的亏。
	spikeKWSeen      = "\\Seen"
	spikeKWFlagged   = "\\Flagged"
	spikeKWAnswered  = "\\Answered"
	spikeKWForwarded = "\\Forwarded"
	spikeKWKeep      = "$spikeKeep"
	// 实测写 \Seen 读回 $seen（web/src/pages/mail/keywords.ts 的 hasKeyword 两种都认），
	// 这里的映射就是那个口径，闸门按同一口径比较集合。
	spikeKWSeenStored = "$seen"
)

var spikeMailUsing = []string{spikeCoreURN, spikeMailURN}

// spikeKWStoredForm 与 web/src/pages/mail/keywords.ts 的 KW_STORED_FORM 一致：规范名 → 服务器存的名字。
// 读侧必须两种名字都认，否则每封信都判成未读——这张表就是那个口径，方向也别搞反。
var spikeKWStoredForm = map[string]string{
	spikeKWSeen:      spikeKWSeenStored,
	spikeKWFlagged:   "$flagged",
	spikeKWAnswered:  "$answered",
	spikeKWForwarded: "$forwarded",
}

// spikeKWCanonicalOf 是上面那张表的反向表（stored → 规范名），用来把读回的键归一后再比集合。
var spikeKWCanonicalOf = spikeReverse(spikeKWStoredForm)

func spikeReverse(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[v] = k
	}
	return out
}

// spike 是一次真机 spike 的请求器 + 夹具台账。
// 台账里的 id 在测试结束时统一 destroy：闸门不许在别人的实例上留垃圾。
type spike struct {
	hc          *http.Client
	api         string
	download    string
	cred        string
	accountID   string
	queryOK     bool
	queryWhy    string
	hasIdentity bool
	identityWhy string

	seq       int
	inbox     string
	emails    []string
	mailboxes []string
	subs      []string
}

// spikeMethod 是 methodResponses 里的一条：方法名（或 error）、别名、参数对象。
type spikeMethod struct {
	name    string
	alias   string
	isError bool
	typ     string
	desc    string
	payload map[string]any
}

func (m spikeMethod) str(k string) string {
	v, _ := m.payload[k].(string)
	return v
}

func (m spikeMethod) mapAt(k string) map[string]any {
	v, _ := m.payload[k].(map[string]any)
	return v
}

// hasIn 判「某个 map 里有没有这个键」——不看真值：实测 updated 成功时的值就是 null，
// 用 `if m.payload["updated"][id] != nil` 会把每次成功都读成失败。
func (m spikeMethod) hasIn(objKey, id string) bool {
	_, ok := m.mapAt(objKey)[id]
	return ok
}

func (m spikeMethod) brief() string {
	if m.isError {
		return "error " + m.typ + " " + truncate(m.desc)
	}
	return truncate(m.name + " " + spikeJSON(m.payload))
}

// call 发一批方法调用。与 jmapCall 不同：这里**不**在 HTTP>=400 时 Fatal，
// 因为负向探针（坏参数）要观察上游到底是方法级 invalidArguments 还是请求级 400。
func (s *spike) call(t *testing.T, using []string, calls []any) (int, string, []spikeMethod) {
	t.Helper()
	status, raw := s.raw(t, using, calls)
	return status, raw, spikeDecode(raw)
}

func (s *spike) call1(t *testing.T, using []string, name string, args map[string]any, alias string) spikeMethod {
	t.Helper()
	_, raw, ms := s.call(t, using, []any{[]any{name, args, alias}})
	m, ok := spikeFind(ms, alias)
	if !ok {
		t.Fatalf("%s（别名 %s）没有拿到可解析的方法响应：HTTP 体 %s", name, alias, truncate(raw))
	}
	return m
}

func (s *spike) raw(t *testing.T, using []string, calls []any) (int, string) {
	t.Helper()
	body, err := json.Marshal(map[string]any{"using": using, "methodCalls": calls})
	if err != nil {
		t.Fatalf("构造 JMAP 请求失败: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, s.api, strings.NewReader(string(body)))
	if err != nil {
		t.Fatalf("构造 JMAP 请求失败: %v", err)
	}
	req.Header.Set("Authorization", basicHeader(s.cred))
	req.Header.Set("Content-Type", "application/json")
	res, err := s.hc.Do(req)
	if err != nil {
		t.Fatalf("JMAP 调用失败: %v", err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(out)
}

// probeIndex：这台实例的 Email/query 到底能不能用（参数完全合法的一条）。
// 探针实例的搜索/解析链是坏的（它自己的日志写 Account ID must be specified before other filters），
// 凡依赖查询/正文的用例据此 Skipf，而不是假装通过。
func (s *spike) probeIndex(t *testing.T) (bool, string) {
	t.Helper()
	m := s.call1(t, spikeMailUsing, "Email/query",
		map[string]any{"accountId": s.accountID, "position": 0, "limit": 1}, "idx")
	if m.isError {
		return false, m.typ + "：" + truncate(m.desc)
	}
	return true, fmt.Sprintf("拿到 %d 个 id", spikeLen(m.payload["ids"])+spikeLen(m.payload["list"]))
}

// probeIdentities：这台机器有没有可用的 Identity。
// 探针实例卡在 bootstrap 模式，唯一账号没有邮件地址 → 建不出 Identity（E-mail address not configured），
// 所以发信链路与正文相关断言都挂在这个条件上。
func (s *spike) probeIdentities(t *testing.T) (bool, string) {
	t.Helper()
	m := s.call1(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, "Identity/get",
		map[string]any{"accountId": s.accountID}, "ident")
	if m.isError {
		return false, m.typ + "：" + truncate(m.desc)
	}
	list, _ := m.payload["list"].([]any)
	if len(list) == 0 {
		return false, "list 为空（这个账号没有邮件地址）"
	}
	return true, fmt.Sprintf("%d 个身份", len(list))
}

// homeMailbox 取本账号的收件箱 id（不硬编码：换一台机器 id 不一定是 a）。
func (s *spike) homeMailbox(t *testing.T) string {
	t.Helper()
	if s.inbox != "" {
		return s.inbox
	}
	m := s.call1(t, spikeMailUsing, "Mailbox/get",
		map[string]any{"accountId": s.accountID, "properties": []string{"id", "role", "name"}}, "mbx")
	if m.isError {
		t.Fatalf("Mailbox/get 报错 %s：%s", m.typ, truncate(m.desc))
	}
	for _, v := range spikeList(m.payload["list"]) {
		mb, _ := v.(map[string]any)
		if mb["role"] == "inbox" {
			if id, _ := mb["id"].(string); id != "" {
				s.inbox = id
				return s.inbox
			}
		}
	}
	t.Fatalf("Mailbox/get 的返回里没有 role=inbox 的邮箱，夹具无处安放：%s", m.brief())
	return ""
}

func (s *spike) subject(purpose string) string {
	s.seq++
	return fmt.Sprintf("spike-%s-%d-%d", purpose, time.Now().Unix(), s.seq)
}

// createEmail 建一封测试邮件并记进台账。夹具建不出来 = 前提不成立，直接 Fatalf。
func (s *spike) createEmail(t *testing.T, alias string, obj map[string]any) string {
	t.Helper()
	m := s.call1(t, spikeMailUsing, "Email/set",
		map[string]any{"accountId": s.accountID, "create": map[string]any{alias: obj}}, "c-"+alias)
	if m.isError {
		t.Fatalf("夹具邮件 %s 建不出来（方法层 %s：%s）", alias, m.typ, truncate(m.desc))
	}
	v, ok := m.mapAt("created")[alias]
	if !ok {
		t.Fatalf("夹具邮件 %s 没有 created 记录：%s", alias, m.brief())
	}
	o, _ := v.(map[string]any)
	id, _ := o["id"].(string)
	if id == "" {
		t.Fatalf("夹具邮件 %s 的 created 值里没有 id：%s", alias, spikeJSON(v))
	}
	s.track(id)
	return id
}

func (s *spike) createMailbox(t *testing.T, name string) string {
	t.Helper()
	m := s.call1(t, spikeMailUsing, "Mailbox/set",
		map[string]any{"accountId": s.accountID, "create": map[string]any{
			"mb": map[string]any{"name": fmt.Sprintf("%s-%d", name, time.Now().Unix())},
		}}, "mbx-set")
	if m.isError {
		t.Fatalf("夹具邮箱建不出来（方法层 %s：%s）", m.typ, truncate(m.desc))
	}
	v, ok := m.mapAt("created")["mb"]
	if !ok {
		t.Fatalf("夹具邮箱没有 created 记录：%s", m.brief())
	}
	o, _ := v.(map[string]any)
	id, _ := o["id"].(string)
	if id == "" {
		t.Fatalf("夹具邮箱的 created 值里没有 id：%s", spikeJSON(v))
	}
	s.mailboxes = append(s.mailboxes, id)
	return id
}

// emailSet 是一次带 create/update/destroy 的 Email/set；args 里已经补好 accountId。
func (s *spike) emailSet(t *testing.T, args map[string]any) spikeMethod {
	t.Helper()
	full := map[string]any{"accountId": s.accountID}
	for k, v := range args {
		full[k] = v
	}
	return s.call1(t, spikeMailUsing, "Email/set", full, "set")
}

func (s *spike) emailSetIfInState(t *testing.T, state, id string, patch map[string]any) spikeMethod {
	t.Helper()
	return s.emailSet(t, map[string]any{"update": map[string]any{id: patch}, "ifInState": state})
}

func (s *spike) getEmail(t *testing.T, id string, props []string) map[string]any {
	t.Helper()
	args := map[string]any{"accountId": s.accountID, "ids": []string{id}}
	if props != nil {
		args["properties"] = props
	}
	m := s.call1(t, spikeMailUsing, "Email/get", args, "get-"+id)
	if m.isError {
		t.Fatalf("Email/get %s 报错 %s：%s", id, m.typ, truncate(m.desc))
	}
	list := spikeList(m.payload["list"])
	if len(list) == 0 {
		t.Fatalf("Email/get %s 没读到（notFound=%s）", id, spikeJSON(m.payload["notFound"]))
	}
	e, _ := list[0].(map[string]any)
	return e
}

// getBody 按前端列表/详情页的取法读正文：不给 properties，fetchBodyValues:true + 正常正值。
func (s *spike) getBody(t *testing.T, id string, maxBytes int) map[string]any {
	t.Helper()
	m := s.call1(t, spikeMailUsing, "Email/get", map[string]any{
		"accountId": s.accountID, "ids": []string{id},
		"fetchBodyValues": true, "maxBodyValueBytes": maxBytes,
	}, "body-"+id)
	if m.isError {
		t.Fatalf("Email/get 正文 %s 报错 %s：%s", id, m.typ, truncate(m.desc))
	}
	list := spikeList(m.payload["list"])
	if len(list) == 0 {
		t.Fatalf("Email/get 正文 %s 没读到（notFound=%s）", id, spikeJSON(m.payload["notFound"]))
	}
	e, _ := list[0].(map[string]any)
	return e
}

func (s *spike) emailState(t *testing.T, id string) string {
	t.Helper()
	m := s.call1(t, spikeMailUsing, "Email/get",
		map[string]any{"accountId": s.accountID, "ids": []string{id}, "properties": []string{"id"}}, "st-"+id)
	if m.isError {
		t.Fatalf("读当前 state 失败 %s：%s", m.typ, truncate(m.desc))
	}
	st := m.str("state")
	if st == "" {
		t.Fatalf("Email/get 没有回 state，乐观并发无从判定：%s", m.brief())
	}
	return st
}

// draftObj 复刻 web/src/pages/mail/jmap.ts 的 buildDraftCreate/partList：
// withBlobID=true 就是前端现在发的那一行 blobId: partId，false 是规范写法的参照组。
func (s *spike) draftObj(home, subj string, withBlobID bool) map[string]any {
	textPart, htmlPart := "tp1", "hp1"
	textVal := "spike plain body: " + subj
	htmlVal := "<p>spike html body: " + subj + "</p>"
	plain := map[string]any{"partId": textPart, "type": "text/plain", "size": len(textVal)}
	rich := map[string]any{"partId": htmlPart, "type": "text/html", "size": len(htmlVal)}
	if withBlobID {
		plain["blobId"] = textPart
		rich["blobId"] = htmlPart
	}
	return map[string]any{
		"mailboxIds":    map[string]any{home: true},
		"keywords":      map[string]any{spikeKWSeen: false},
		"subject":       subj,
		"sentAt":        time.Now().UTC().Format(time.RFC3339),
		"bodyStructure": map[string]any{"type": "multipart/alternative", "parts": []any{plain, rich}},
		"bodyValues": map[string]any{
			textPart: map[string]any{"partId": textPart, "value": textVal},
			htmlPart: map[string]any{"partId": htmlPart, "value": htmlVal},
		},
	}
}

// logMIME 下载这封邮件的 blob：正文到底是在 create 时就丢了，还是只在读回时读不到，这条能分开。
// 只记录、不判定（这台实例的解析链本身是坏的，判红了也说明不了协议）。
func (s *spike) logMIME(t *testing.T, email map[string]any, label string) {
	t.Helper()
	blobID, _ := email["blobId"].(string)
	if blobID == "" || s.download == "" {
		t.Logf("%s 的 MIME 下载跳过（没有 blobId 或 download 模板）", label)
		return
	}
	u := Expand(s.download, map[string]string{
		"accountId": s.accountID, "blobId": blobID, "type": "text/plain", "name": "spike.eml",
	})
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		t.Logf("%s 的 MIME 下载构造失败: %v", label, err)
		return
	}
	req.Header.Set("Authorization", basicHeader(s.cred))
	res, err := s.hc.Do(req)
	if err != nil {
		t.Logf("%s 的 MIME 下载失败: %v", label, err)
		return
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	// 数一下 MIME 边界行：multipart 的部件数 = 边界行数 - 1。只剩一对闭合边界 = 一个部件都没写进去。
	flat := strings.ReplaceAll(string(body), "\r\n", "\n")
	boundaries := 0
	for _, line := range strings.Split(flat, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "--") {
			boundaries++
		}
	}
	t.Logf("%s 的 MIME 原文 %d 字节，边界行 %d 个 ⇒ 部件约 %d 个（索引无关的直接证据：部件为 0 就说明正文在 create 时就丢了，"+
		"不是读回读不到）", label, len(body), boundaries, boundaries-1)
}

func (s *spike) track(emailID string)      { s.emails = append(s.emails, emailID) }
func (s *spike) trackSubmission(id string) { s.subs = append(s.subs, id) }

// cleanup 把这一轮建出来的东西删掉：先 submission、再邮件、最后邮箱（非空邮箱删不掉）。
// 只 Logf 不 Fatal：清理失败不该把已经判完的闸门染红，但必须让人看见。
func (s *spike) cleanup(t *testing.T) {
	if len(s.subs) > 0 {
		_, raw := s.raw(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, []any{[]any{"EmailSubmission/set",
			map[string]any{"accountId": s.accountID, "destroy": s.subs}, "clean-sub"}})
		t.Logf("清理 submission %v：%s", s.subs, truncate(raw))
	}
	if len(s.emails) > 0 {
		_, raw := s.raw(t, spikeMailUsing, []any{[]any{"Email/set",
			map[string]any{"accountId": s.accountID, "destroy": s.emails}, "clean-mail"}})
		t.Logf("清理邮件 %d 封：%s", len(s.emails), truncate(raw))
	}
	if len(s.mailboxes) > 0 {
		_, raw := s.raw(t, spikeMailUsing, []any{[]any{"Mailbox/set",
			map[string]any{"accountId": s.accountID, "destroy": s.mailboxes}, "clean-mbx"}})
		t.Logf("清理邮箱 %v：%s", s.mailboxes, truncate(raw))
	}
}

// rejectsBadArg 判断「这条 Email/query 是不是因为参数类型被拒」。
// 实测上游有两种通道：方法级 invalidArguments（带 serde 文案），或整请求 HTTP 400 notRequest（文案看不到）。
// 两种都算「被拒」——闸门要的是「字符串/枚举形式不接受、整数/布尔接受」这个事实本身。
type spikeReject struct {
	shape    string
	message  string
	rejected bool
}

func (s *spike) rejectsBadArg(t *testing.T, args map[string]any) spikeReject {
	t.Helper()
	status, raw, ms := s.call(t, spikeMailUsing, []any{[]any{"Email/query", args, "arg"}})
	if status >= 400 {
		return spikeReject{shape: fmt.Sprintf("http%d", status), message: raw, rejected: true}
	}
	if len(ms) == 0 {
		return spikeReject{shape: "unparsable", message: raw}
	}
	m := ms[0]
	if !m.isError {
		return spikeReject{shape: spikeShapeAccepted}
	}
	if m.typ == spikeShapeBadArgs {
		return spikeReject{shape: "invalidArguments", message: m.desc, rejected: true}
	}
	return spikeReject{shape: "method-error:" + m.typ, message: m.desc}
}

func spikeDecode(raw string) []spikeMethod {
	var envelope struct {
		MethodResponses []json.RawMessage `json:"methodResponses"`
	}
	if err := json.Unmarshal([]byte(raw), &envelope); err != nil {
		return nil
	}
	out := make([]spikeMethod, 0, len(envelope.MethodResponses))
	for _, one := range envelope.MethodResponses {
		var arr []json.RawMessage
		if err := json.Unmarshal(one, &arr); err != nil || len(arr) < 2 {
			continue
		}
		var name string
		_ = json.Unmarshal(arr[0], &name)
		var payload map[string]any
		if err := json.Unmarshal(arr[1], &payload); err != nil {
			continue
		}
		m := spikeMethod{name: name, payload: payload, isError: name == "error"}
		if len(arr) >= 3 {
			_ = json.Unmarshal(arr[2], &m.alias)
		}
		if m.isError {
			m.typ, _ = payload["type"].(string)
			m.desc, _ = payload["description"].(string)
		}
		out = append(out, m)
	}
	return out
}

func spikeFind(ms []spikeMethod, alias string) (spikeMethod, bool) {
	for _, m := range ms {
		if m.alias == alias {
			return m, true
		}
	}
	return spikeMethod{}, false
}

// spikeTrueKeywords 把读回的 keywords 归一成「真值标记的规范名集合」：
// \Xxx 与服务器存的 $xxx 算同一个标记（口径抄 web/src/pages/mail/keywords.ts 的 hasKeyword）。
func spikeTrueKeywords(v any) []string {
	out := []string{}
	for k, val := range spikeMap(v) {
		if on, _ := val.(bool); !on {
			continue
		}
		if c, ok := spikeKWCanonicalOf[k]; ok {
			out = append(out, c)
			continue
		}
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// spikeHasKeyword 认两种名字：只认 \Xxx 的读法就是「所有信都显示未读」那个故障的根源。
func spikeHasKeyword(v any, canonical string) bool {
	m := spikeMap(v)
	if on, _ := m[canonical].(bool); on {
		return true
	}
	if stored, ok := spikeKWStoredForm[canonical]; ok {
		if on, _ := m[stored].(bool); on {
			return true
		}
	}
	return false
}

// spikeTrueKeys 用于 mailboxIds（同样是「键 + 布尔」的形状）。
func spikeTrueKeys(v any) []string {
	out := []string{}
	for k, val := range spikeMap(v) {
		if on, _ := val.(bool); on {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func spikeSameSet(got []string, want []string) bool {
	w := append([]string{}, want...)
	sort.Strings(w)
	if len(got) != len(w) {
		return false
	}
	for i := range got {
		if got[i] != w[i] {
			return false
		}
	}
	return true
}

func spikeMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	if m == nil {
		return map[string]any{}
	}
	return m
}

func spikeList(v any) []any {
	l, _ := v.([]any)
	return l
}

func spikeLen(v any) int {
	switch x := v.(type) {
	case []any:
		return len(x)
	case map[string]any:
		return len(x)
	case nil:
		return 0
	}
	return 0
}

func spikeEmpty(v any) bool { return spikeLen(v) == 0 }

// spikeFirstBodyValue 取 bodyValues 里第一个非空的 value 字符串。
func spikeFirstBodyValue(email map[string]any) string {
	for _, v := range spikeMap(email["bodyValues"]) {
		item, _ := v.(map[string]any)
		if s, _ := item["value"].(string); s != "" {
			return s
		}
	}
	return ""
}

func spikeJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf("<无法序列化 %T>", v)
	}
	return string(b)
}
