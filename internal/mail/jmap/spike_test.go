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
//	NEXADMIN_MAIL_SPIKE_SEND    设成任意值才跑 A10：那条会真的投递一封邮件（实测本域不存在的收件人当场回 550）
//
// 跑法：go test ./internal/mail/jmap/ -run TestSpike -v
// 字段形状与鉴权方式已在 0.16.26 实测（见 internal/mail/stalwart/admin.go 末尾的实测记录，
// 数据面那一半见 internal/modules/mail/README.md 的实测表），
// 这条闸门的作用变成：升级 Stalwart 后确认这些事实仍然成立。
// 前提：这台实例要是**正常模式、已完成 bootstrap、有真实邮箱地址**的机器——
// A9/A10 早期在一台 bootstrap 模式、解析链坏掉的探针实例上只能 Skipf，从那台机器读出的
// 「不返回 preview」「正文读不回」「级联静默忽略」后来都被正常模式实例推翻并改成了硬断言。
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
	// 这批断言存在的唯一理由：它们哪天变了，界面上是「所有信都显示未读」「点了没反应」「草稿存进去是空的」这种**静默故障**，
	// 单元测全绿也照样坏，只有对真机重跑才看得见。所以每条都写成「事实变了就红」，
	// 不写成「我们代码恰好还能跑」。
	//
	// A9/A10 早期是在一台 bootstrap 模式、搜索/解析链坏掉的探针实例上写的，只能 Skipf；
	// 那台机器上得到的「服务器不返回 preview」「bodyValues 读不回」「级联静默忽略」全是**坏实例的观测**，
	// 现在已在正常模式 + 真实邮箱账号的实例上重测并改成硬断言（见 internal/modules/mail/README.md 的实测表）。
	s := &spike{hc: hc, api: api, uploadURL: upload, download: download, cred: cred, accountID: accountID}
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

	t.Run("A9 正文：写入用 subParts（parts 被静默忽略），读取按部件 blobId 下载", func(t *testing.T) {
		// 实测于**正常模式、已完成 bootstrap、有真实邮箱账号**的 Stalwart 0.16.26（probe 实例：
		// 取证脚本 bodyshapes*.js / mimeblob.js / cascade.js / r7.js / r8.js，输出 r2–r8.txt 与 cascade.txt）。
		// A9 拆成六段互相独立的事实，每段只用一个断言钉住一条，谁变了红谁：
		//   1 写：create 的部件表字段名是 **subParts**（inline 文本靠同请求的 bodyValues）；
		//   2 读：`bodyValues` 在这台服务器上**永远是 {}**，正文只能拿部件自己的 blobId 走 download 取；
		//   3 摘要：`preview` 是真实可用的属性（默认属性集里就带，值就是正文前缀）；
		//   4 反例：写成 `parts:` 服务器**静默忽略**——建得出来、读回 subParts 是空数组、导出的 MIME 是空身体；
		//   5 附件：部件的 blobId 必须是真 blob，disposition 决定有没有 Content-Disposition，顶层 blobId 这条路不通；
		//   6 关键字：存成 $seen/$flagged（自定义原样保留），但 `Email/query` 的 hasKeyword/notKeyword
		//     **两种拼写都匹配、且大小写不敏感**。
		home := s.homeMailbox(t)
		sentAt := time.Now().UTC().Format(time.RFC3339)
		subj := s.subject("a9-body")
		plainMarker := "A9-PLAIN-" + subj
		htmlMarker := "<p>A9-HTML-" + subj + "</p>"
		bodyValues := map[string]any{
			"tp1": map[string]any{"value": plainMarker},
			"hp1": map[string]any{"value": htmlMarker},
		}
		parts := []any{
			map[string]any{"partId": "tp1", "type": "text/plain"},
			map[string]any{"partId": "hp1", "type": "text/html"},
		}

		// ---- 1. 写入侧：subParts + 同请求的 bodyValues（inline 文本，不需要 blob）拼出完整 MIME ----
		idSub := s.createEmail(t, "a9-subparts", map[string]any{
			"mailboxIds":    map[string]any{home: true},
			"subject":       subj,
			"sentAt":        sentAt,
			"bodyStructure": map[string]any{"type": "multipart/alternative", "subParts": parts},
			"bodyValues":    bodyValues,
		})
		ok := s.getEmail(t, idSub, []string{"id", "size", "blobId", "bodyStructure", "textBody", "htmlBody", "bodyValues", "preview"})
		okMIME := s.downloadBody(t, spikeStr(ok["blobId"]), "application/octet-stream")
		if !strings.Contains(okMIME, plainMarker) || !strings.Contains(okMIME, htmlMarker) {
			t.Errorf("用 subParts 建的邮件，导出的 MIME 里没有写进正文（实测两段都在：text/plain 与 text/html）：%s", truncate(okMIME))
		}
		if !strings.Contains(okMIME, "multipart/alternative") {
			t.Errorf("subParts 写法没拼出 multipart 结构（实测是 multipart/alternative + 两个 7bit 部件）：%s", truncate(okMIME))
		}
		okSize := spikeInt(ok["size"])
		t.Logf("subParts 写法：id=%s size=%d MIME %d 字节", idSub, okSize, len(okMIME))

		// 读回的树：外层 multipart 的 partId 是 null，部件表在 subParts 里且有两项。
		bs := spikeMap(ok["bodyStructure"])
		if v, present := bs["partId"]; present && v != nil {
			t.Errorf("外层 multipart 的 bodyStructure.partId 实测是 null，现在回了 %q：客户端若按它索引部件会取错", spikeJSON(v))
		}
		okSub, present := bs["subParts"]
		if !present {
			t.Fatalf("读回的 bodyStructure 里没有 subParts 键（实测是个数组）：%s", spikeJSON(ok["bodyStructure"]))
		}
		if n := spikeLen(okSub); n != 2 {
			t.Errorf("subParts 建出来的邮件，读回 bodyStructure.subParts 应当是 2 项，实际 %d 项：%s", n, spikeJSON(okSub))
		}

		// textBody / htmlBody：各 1 个部件，带**真 blobId**，且 partId 是服务器分配的（我们写的 tp1/hp1 不回显）。
		textParts, htmlParts := spikeBodyParts(ok["textBody"]), spikeBodyParts(ok["htmlBody"])
		if len(textParts) != 1 || len(htmlParts) != 1 {
			t.Fatalf("实测读回应当是 textBody 1 项 + htmlBody 1 项，实际 %d + %d（textBody=%s htmlBody=%s）",
				len(textParts), len(htmlParts), spikeJSON(ok["textBody"]), spikeJSON(ok["htmlBody"]))
		}
		for _, p := range append(append([]spikeBodyPart{}, textParts...), htmlParts...) {
			if p.blobID == "" {
				t.Errorf("部件 %s（type=%s）没有 blobId：这台服务器上正文只能靠它下载，缺了就等于读不到正文", p.partID, p.typ)
				continue
			}
			if p.partID == "tp1" || p.partID == "hp1" {
				t.Errorf("部件把 create 时写的 partId %q 原样回显了（实测服务器自己分配 \"1\"/\"2\"，不回显）：%s",
					p.partID, spikeJSON(ok["textBody"]))
			}
			wantSize := len(plainMarker)
			if p.typ == "text/html" {
				wantSize = len(htmlMarker)
			}
			if p.size != wantSize {
				t.Errorf("%s 部件的 size = %d，实测应当正好等于该部件正文的字节数 %d", p.typ, p.size, wantSize)
			}
		}

		// ---- 2. 读取侧：bodyValues 永远是空 map，正文靠**部件 blobId** 下载 ----
		for _, style := range []struct {
			label string
			props any
			max   int
		}{
			{"不给 properties（默认属性集）+ fetchBodyValues + 1MB", nil, 1 << 20},
			{"显式只要 textBody+htmlBody+bodyValues + 1MB", []string{"id", "textBody", "htmlBody", "bodyValues"}, 1 << 20},
			{"显式只要 bodyValues + 256KB", []string{"id", "bodyValues"}, 256 << 10},
		} {
			args := map[string]any{"fetchBodyValues": true, "maxBodyValueBytes": style.max}
			if style.props != nil {
				args["properties"] = style.props
			}
			e := s.getEmailArgs(t, idSub, args)
			bv, has := e["bodyValues"]
			if !has {
				t.Errorf("%s：响应里连 bodyValues 键都没有（实测三种取法都回空 map {}）：keys=%s", style.label, spikeKeys(e))
				continue
			}
			if n := spikeLen(bv); n != 0 {
				t.Errorf("%s：bodyValues 竟然回了 %d 项内容（实测这台服务器永远回空 map，正文只给部件 blobId）：%s",
					style.label, n, spikeJSON(bv))
			}
		}

		// 正文的实际取法：部件 blobId + accept=该部件 type → 直接返回该部件正文。
		for _, p := range append(append([]spikeBodyPart{}, textParts...), htmlParts...) {
			if p.blobID == "" {
				continue // 上面已经判过红
			}
			want := plainMarker
			if p.typ == "text/html" {
				want = htmlMarker
			}
			got := strings.TrimSpace(s.downloadBody(t, p.blobID, p.typ))
			if got != want {
				t.Errorf("下载部件 %s（type=%s，blobId=%s…）拿到的不是它的正文：期望 %q，实测 %q",
					p.partID, p.typ, spikeShort(p.blobID), want, truncate(got))
			}
		}

		// ---- 3. preview 是真实可用的属性（列表页摘要就靠它） ----
		def := s.getEmail(t, idSub, nil) // 不给 properties：走默认属性集
		if v, has := def["preview"]; !has {
			t.Errorf("Email/get 不给 properties 的默认属性集里没有 preview（实测这个键就在里面，值就是正文前缀）：keys=%s", spikeKeys(def))
		} else if pv, _ := v.(string); !strings.Contains(pv, plainMarker) {
			t.Errorf("默认属性集回 preview 了，但值不是纯文本正文（实测 = 正文前缀 %q）：%q", plainMarker, truncate(pv))
		}
		explicit := s.getEmail(t, idSub, []string{"id", "preview"})
		if pv, _ := explicit["preview"].(string); !strings.Contains(pv, plainMarker) {
			t.Errorf("显式把 preview 写进 properties 却拿不到正文前缀（实测照样回）：%q", spikeJSON(explicit["preview"]))
		}

		// ---- 4. 写成 parts：服务器**静默忽略**，正文全丢（这就是踩过的坑） ----
		// web/src/pages/mail/draft.ts 的 bodyStructureOf/partList 现在发的就是这个形状（parts + blobId: partId），
		// 所以草稿存进去是空身体而且全程零报错。断言的价值：哪天服务器改成报错、或改成支持 parts，我们立刻知道。
		idParts := s.createEmail(t, "a9-parts", map[string]any{
			"mailboxIds":    map[string]any{home: true},
			"subject":       subj + "-parts",
			"sentAt":        sentAt,
			"bodyStructure": map[string]any{"type": "multipart/alternative", "parts": parts},
			"bodyValues":    bodyValues,
		})
		bad := s.getEmail(t, idParts, []string{"id", "size", "blobId", "bodyStructure", "textBody", "htmlBody", "bodyValues"})
		badMIME := s.downloadBody(t, spikeStr(bad["blobId"]), "application/octet-stream")
		if strings.Contains(badMIME, plainMarker) || strings.Contains(badMIME, htmlMarker) {
			t.Errorf("用 `parts:` 建的邮件居然有正文了（实测这台服务器把它静默忽略，只剩一对 boundary 行）：%s", truncate(badMIME))
		}
		if !strings.Contains(badMIME, "multipart/alternative") {
			t.Errorf("parts 写法连 multipart 头都没了，与实测形状（有 boundary 声明、身体为空）不符，先复核这条探针：%s", truncate(badMIME))
		}
		if sp, has := spikeMap(bad["bodyStructure"])["subParts"]; !has {
			t.Errorf("parts 写法读回的 bodyStructure 里没有 subParts 键（实测是 bodyStructure.subParts:[]）：%s", spikeJSON(bad["bodyStructure"]))
		} else if n := spikeLen(sp); n != 0 {
			t.Errorf("parts 写法读回的 subParts 有 %d 项（实测是空数组 = 一个部件都没写进去）：%s", n, spikeJSON(sp))
		}
		if n := spikeLen(bad["textBody"]); n != 0 {
			t.Errorf("parts 写法读回 textBody 有 %d 项（实测是 []，界面因此读到空正文）：%s", n, spikeJSON(bad["textBody"]))
		}
		if gotSize := spikeInt(bad["size"]); gotSize >= okSize {
			t.Errorf("parts 写建的邮件 size=%d，不比 subParts 写法（size=%d）小：正文没被丢掉？实测 parts 写法只落 300 多字节的空身体",
				gotSize, okSize)
		}
		t.Logf("parts 写法（前端现形状）证据：size=%d，MIME=%s", spikeInt(bad["size"]), truncate(badMIME))

		// ---- 5. 嵌套 multipart + 附件：blobId 必须是真 blob，disposition 决定 Content-Disposition ----
		attBody := "A9-ATTACH-BYTES-" + subj
		attBlob, attSize := s.uploadBlob(t, attBody, "application/octet-stream")
		nestedPlain := "A9-NESTED-PLAIN-" + subj
		nestedBS := func(withDisposition bool) map[string]any {
			leaf := map[string]any{"type": "application/octet-stream", "blobId": attBlob, "size": attSize, "name": "note.bin"}
			if withDisposition {
				leaf["disposition"] = "attachment"
			}
			return map[string]any{"type": "multipart/mixed", "subParts": []any{
				map[string]any{"type": "multipart/alternative", "subParts": []any{
					map[string]any{"partId": "tp1", "type": "text/plain"},
				}},
				leaf,
			}}
		}
		nestedV := map[string]any{"tp1": map[string]any{"value": nestedPlain}}

		idNoDisp := s.createEmail(t, "a9-attach-nodisp", map[string]any{
			"mailboxIds": map[string]any{home: true}, "subject": s.subject("a9-attach-nodisp"),
			"sentAt": sentAt, "bodyStructure": nestedBS(false), "bodyValues": nestedV,
		})
		noDispMIME := s.downloadBody(t, spikeStr(s.getEmail(t, idNoDisp, []string{"id", "blobId"})["blobId"]), "application/octet-stream")
		if n := spikeBoundaryCount(noDispMIME); n < 2 {
			t.Errorf("嵌套 subParts（mixed 里套 alternative）只导出 %d 个 boundary（实测是两层 boundary 的两段结构）：%s", n, truncate(noDispMIME))
		}
		if !strings.Contains(noDispMIME, nestedPlain) || !strings.Contains(noDispMIME, "note.bin") {
			t.Errorf("嵌套写入后 MIME 里缺正文或缺附件名（实测两段都在）：%s", truncate(noDispMIME))
		}
		if strings.Contains(noDispMIME, "Content-Disposition: attachment") {
			t.Errorf("部件只给了 name、没给 disposition，导出却带上了 Content-Disposition: attachment（实测这台服务器不加，只输出 `Content-Type: application/octet-stream; name=\"note.bin\"`）：%s", truncate(noDispMIME))
		}

		idDisp := s.createEmail(t, "a9-attach-disp", map[string]any{
			"mailboxIds": map[string]any{home: true}, "subject": s.subject("a9-attach-disp"),
			"sentAt": sentAt, "bodyStructure": nestedBS(true), "bodyValues": nestedV,
		})
		dispMIME := s.downloadBody(t, spikeStr(s.getEmail(t, idDisp, []string{"id", "blobId"})["blobId"]), "application/octet-stream")
		if !strings.Contains(dispMIME, "Content-Disposition: attachment") || !strings.Contains(dispMIME, `filename="note.bin"`) {
			t.Errorf("显式写 disposition:\"attachment\" 后，MIME 里应当有 Content-Disposition: attachment; filename=\"note.bin\"（实测就有）：%s", truncate(dispMIME))
		}

		// 假 blobId（把 partId 当 blobId 写）：blob 不存在时 create 直接落到 notCreated。
		fake := s.tryCreate(t, "a9-fakeblob", map[string]any{
			"mailboxIds": map[string]any{home: true}, "subject": s.subject("a9-fakeblob"), "sentAt": sentAt,
			"bodyStructure": map[string]any{"type": "multipart/mixed", "subParts": []any{
				map[string]any{"type": "application/octet-stream", "blobId": "tp1", "size": 1, "name": "note.bin"},
			}},
		})
		nc := spikeObjectError(fake, "a9-fakeblob")
		if nc.typ == "" {
			t.Errorf("subParts 里写假 blobId（=partId，且那个 blob 不存在）居然建成功了（实测整条 create 被拒）：%s", fake.brief())
			if id := spikeCreatedID(fake, "a9-fakeblob"); id != "" {
				s.track(id) // 意外建出来的也要收掉，别在别人实例上留垃圾
			}
		} else {
			if nc.typ != "invalidProperties" {
				t.Errorf("假 blobId 的失败类型是 %q，实测是 invalidProperties：%s", nc.typ, truncate(nc.desc))
			}
			if nc.desc != "Cannot set property." {
				t.Errorf("假 blobId 的文案是 %q，实测是 \"Cannot set property.\"", nc.desc)
			}
			if !spikeSameStrings(nc.fields, []string{"bodyStructure/blobId"}) {
				t.Errorf("假 blobId 报的属性是 %s，实测是 [\"bodyStructure/blobId\"]", spikeJSON(nc.fields))
			}
		}

		// 顶层 blobId（整封 MIME 导入）这条路不通：三种写法都被拒。
		for _, variant := range []struct {
			label string
			obj   map[string]any
		}{
			{"只给 blobId", map[string]any{"mailboxIds": map[string]any{home: true}, "blobId": attBlob}},
			{"blobId + keywords", map[string]any{"mailboxIds": map[string]any{home: true}, "blobId": attBlob, "keywords": map[string]any{"$spikeTopBlob": true}}},
			{"blobId + subject 覆盖", map[string]any{"mailboxIds": map[string]any{home: true}, "blobId": attBlob, "subject": s.subject("a9-topblob")}},
		} {
			const alias = "a9-topblob"
			m := s.tryCreate(t, alias, variant.obj)
			nc := spikeObjectError(m, alias)
			if nc.typ == "" {
				t.Errorf("Email/set.create 顶层给 blobId（%s）居然成功了（实测三种写法一律被拒，整封 MIME 导入这条路不通）：%s",
					variant.label, m.brief())
				if id := spikeCreatedID(m, alias); id != "" {
					s.track(id)
				}
				continue
			}
			if nc.typ != "invalidProperties" {
				t.Errorf("顶层 blobId（%s）的失败类型是 %q，实测是 invalidProperties", variant.label, nc.typ)
			}
			if !spikeSameStrings(nc.fields, []string{"blobId"}) {
				t.Errorf("顶层 blobId（%s）仍被拒，但 properties 是 %s，实测只列 [\"blobId\"]（文案 Invalid property or value.）",
					variant.label, spikeJSON(nc.fields))
			}
		}

		// ---- 6. 关键字的存储形式 + Email/query 的匹配拼写（大小写不敏感、两种名字都认） ----
		kwBox := s.createMailbox(t, "a9-kw")
		seenSubj := s.subject("a9-kw-seen")
		seenID := s.createEmail(t, "a9-kw-seen", map[string]any{
			"mailboxIds": map[string]any{kwBox: true}, "subject": seenSubj,
			"keywords": map[string]any{spikeKWSeen: true, spikeKWFlagged: true, spikeKWKeep: true},
		})
		unseenID := s.createEmail(t, "a9-kw-unseen", map[string]any{
			"mailboxIds": map[string]any{kwBox: true}, "subject": s.subject("a9-kw-unseen"),
		})
		rawKW := spikeMap(s.getEmail(t, seenID, []string{"id", "keywords"})["keywords"])
		if on, has := rawKW[spikeKWKeep].(bool); !has || !on {
			t.Errorf("自定义关键字 %s 没有原样保留（实测未知关键字就是原样存回）：%s", spikeKWKeep, spikeJSON(rawKW))
		}
		if !spikeHasKeyword(rawKW, spikeKWSeen) || !spikeHasKeyword(rawKW, spikeKWFlagged) {
			t.Errorf(`写 {\Seen,\Flagged} 后读回认不出这两个标记（实测存成小写形式，读侧两种名字都要认）：%s`, spikeJSON(rawKW))
		}
		t.Logf("关键字存形（实测）：写 %s → 读回 %s",
			spikeJSON([]string{spikeKWSeen, spikeKWFlagged, spikeKWKeep}), spikeKeysSorted(rawKW))

		// 索引可能略有滞后：先用客户端实际发的那一拼（\Seen）等到能查见，再拿它当基准比其余拼写。
		baseTotal, baseIDs := -1, []string(nil)
		for attempt := 0; attempt < 6; attempt++ {
			ids, total, m := s.queryFilter(t, map[string]any{"inMailbox": kwBox, "hasKeyword": spikeKWSeen})
			if m.isError {
				t.Fatalf("hasKeyword 查询在方法层就报 %s：%s —— 索引/查询面坏了，这条拼写匹配无从判定", m.typ, truncate(m.desc))
			}
			baseTotal, baseIDs = total, ids
			if spikeContains(ids, seenID) && !spikeContains(ids, unseenID) {
				break
			}
			time.Sleep(400 * time.Millisecond)
		}
		if !spikeContains(baseIDs, seenID) {
			t.Fatalf("等了三秒，hasKeyword(%q) 仍查不到刚写上关键字的那封（实测立即就能查到）：ids=%s total=%d",
				spikeKWSeen, spikeJSON(baseIDs), baseTotal)
		}
		for _, spelling := range []string{spikeKWSeen, spikeKWSeenStored, "\\seen", "$Seen", spikeKWFlagged, "$flagged"} {
			ids, total, m := s.queryFilter(t, map[string]any{"inMailbox": kwBox, "hasKeyword": spelling})
			if m.isError {
				t.Errorf("hasKeyword(%q) 报错 %s：%s", spelling, m.typ, truncate(m.desc))
				continue
			}
			if total != 1 || len(ids) != 1 || ids[0] != seenID {
				t.Errorf(`hasKeyword(%q) 在邮箱 %s 里应当只命中那封标了记的信 %s（实测 \Seen/$seen/\seen/$Seen 四种拼写命中同一批，`+
					"大小写与两种写法都不敏感）：total=%d ids=%s", spelling, kwBox, seenID, total, spikeJSON(ids))
			}
			nids, ntotal, nm := s.queryFilter(t, map[string]any{"inMailbox": kwBox, "notKeyword": spelling})
			if nm.isError {
				t.Errorf("notKeyword(%q) 报错 %s：%s", spelling, nm.typ, truncate(nm.desc))
				continue
			}
			if spikeContains(nids, seenID) {
				t.Errorf("notKeyword(%q) 竟然把有该关键字的 %s 也返回了（实测正是靠它筛未读）：ids=%s", spelling, seenID, spikeJSON(nids))
			}
			if len(nids) != 1 || nids[0] != unseenID || ntotal != 1 {
				t.Errorf(`notKeyword(%q) 应当恰好返回那封没标记的信 %s（实测 total=1、ids 就是它）：total=%d ids=%s`, spelling, unseenID, ntotal, spikeJSON(nids))
			}
		}
		if spikeContains(baseIDs, unseenID) {
			t.Errorf("hasKeyword(%q) 把没标记的那封也捞进来了（实测未读那封不在结果里）：ids=%s", spikeKWSeen, spikeJSON(baseIDs))
		}
	})

	t.Run("A10 发信链路：EmailSubmission/set 不收任何级联字段，草稿要客户端自己搬", func(t *testing.T) {
		if !s.hasIdentity {
			t.Skipf("这台实例没有可用身份（Identity/get %s），发信链路整条跑不通。**跳过 ≠ 通过**。", s.identityWhy)
			return
		}
		if os.Getenv("NEXADMIN_MAIL_SPIKE_SEND") == "" {
			t.Skip("身份可用，但这条会把邮件真的投递出去（实测会走 SMTP：拿不到人就回 550 并写进 deliveryStatus），" +
				"闸门默认不投信：需要时设 NEXADMIN_MAIL_SPIKE_SEND=1 再跑。**跳过 ≠ 通过**。")
			return
		}
		drafts := s.mailboxWithRole(t, "drafts")
		sent := s.mailboxWithRole(t, "sent")

		// 身份与收件人：收件人用**本域一定不存在的本地部分**，保证只会产生退信，不会真发到谁的邮箱。
		identityID, identityEmail := s.firstIdentity(t)
		at := strings.Index(identityEmail, "@")
		if at <= 0 {
			t.Fatalf("身份 %q 的地址 %q 没有域名，造不出收件人", identityID, identityEmail)
		}
		rcpt := fmt.Sprintf("spike-no-such-user-%d@%s", time.Now().Unix(), identityEmail[at+1:])

		// ---- 1. 只给 {identityId, emailId:#别名}：提交成功，且 undoStatus 直接就是 final（没有撤销窗口） ----
		// #别名 只在**同一个请求里**的上一条 set 之后有效，所以草稿与提交必须一批发（这条路实测可用）。
		draftM, subM := s.submitBatch(t, "send", s.draftObj(drafts, s.subject("submission"), rcpt), map[string]any{
			"identityId": identityID, "emailId": "#send",
		})
		if draftM.isError {
			t.Fatalf("草稿都建不出来（Email/set %s：%s）", draftM.typ, truncate(draftM.desc))
		}
		draftID := spikeCreatedID(draftM, "send")
		if draftID == "" {
			t.Fatalf("Email/set.create 没回 id：%s", draftM.brief())
		}
		s.track(draftID)
		if subM.isError {
			t.Fatalf("EmailSubmission/set 方法层报错 %s：%s", subM.typ, truncate(subM.desc))
		}
		if nc := spikeObjectError(subM, "sub"); nc.typ != "" {
			t.Fatalf("只给 identityId+emailId 的提交都被拒了（实测这是唯一能成功的形状）：type=%s properties=%s desc=%s",
				nc.typ, spikeJSON(nc.fields), truncate(nc.desc))
		}
		created := subM.mapAt("created")
		v, okSub := created["sub"]
		if !okSub {
			t.Fatalf("created 里没有 submission：%s", subM.brief())
		}
		sub, isObj := v.(map[string]any)
		if !isObj {
			t.Errorf("created.submission 不是对象而是 %s：前端要从里面取 id/undoStatus", spikeJSON(v))
			return
		}
		sid, _ := sub["id"].(string)
		if sid == "" {
			t.Errorf("created.submission 没有 id 字段：%s", spikeJSON(v))
		} else {
			s.trackSubmission(sid)
		}
		// 旧记录写的是 pending（前端据此显示「可撤销」）——实测这台机器直接就是 final，没有撤销窗口。
		if st, _ := sub["undoStatus"].(string); st != "final" {
			t.Errorf("created.submission.undoStatus = %q，实测是 final（这台服务器没有撤销窗口，界面上的「撤销发送」按它显示就是假的）：%s",
				st, spikeJSON(v))
		}
		if sa, _ := sub["sendAt"].(string); sa == "" {
			t.Errorf("created.submission 没有 sendAt（实测有，形如 2026-10-19T02:39:28Z）：%s", spikeJSON(v))
		}

		// ---- 2. 提交成功 ≠ 草稿离开 Drafts：不会自动进已发送，移动只能客户端自己补 ----
		now := s.getEmail(t, draftID, []string{"id", "mailboxIds"})
		boxes := spikeTrueKeys(now["mailboxIds"])
		if !spikeContains(boxes, drafts) {
			t.Errorf("提交后草稿的 mailboxIds 里居然没有 Drafts %s（实测它原地不动，仍是 {%q:true}）：%s", drafts, drafts, spikeJSON(now["mailboxIds"]))
		}
		if spikeContains(boxes, sent) {
			t.Errorf("提交后草稿自己进了已发送 %s（实测不会自动移动，只有客户端补一次 Email/set 才会）：%s", sent, spikeJSON(now["mailboxIds"]))
		}

		// ---- 3. 级联字段一个都不收（这推翻了两条旧记录：既不是「引用不存在的对象时静默忽略」，也不是「能用来搬草稿」） ----
		// 六种写法各建一份草稿单独提交：真实 id 键、#真实id 键、只 mailboxIds、只 keywords、两者都给、二元数组形式，
		// 外加 onSuccessDestroyEmail。实测一律 notCreated，properties 里只有那个字段名本身，与对象在不在无关。
		cascadeCases := []struct {
			label string
			build func(d string) map[string]any
			field string
		}{
			{"onSuccessUpdateEmail 按邮件真实 id 键", func(d string) map[string]any {
				return map[string]any{"identityId": identityID, "emailId": d,
					"onSuccessUpdateEmail": map[string]any{d: map[string]any{"mailboxIds": map[string]any{sent: true}}}}
			}, "onSuccessUpdateEmail"},
			{"onSuccessUpdateEmail 只给 keywords", func(d string) map[string]any {
				return map[string]any{"identityId": identityID, "emailId": d,
					"onSuccessUpdateEmail": map[string]any{d: map[string]any{"keywords": map[string]any{spikeKWKeep: true}}}}
			}, "onSuccessUpdateEmail"},
			{"onSuccessUpdateEmail 用 #邮件id 键", func(d string) map[string]any {
				return map[string]any{"identityId": identityID, "emailId": d,
					"onSuccessUpdateEmail": map[string]any{"#" + d: map[string]any{"mailboxIds": map[string]any{sent: true}}}}
			}, "onSuccessUpdateEmail"},
			{"onSuccessUpdateEmail 二元数组形式", func(d string) map[string]any {
				return map[string]any{"identityId": identityID, "emailId": d,
					"onSuccessUpdateEmail": []any{d, map[string]any{"mailboxIds": map[string]any{sent: true}}}}
			}, "onSuccessUpdateEmail"},
			{"onSuccessUpdateEmail mailboxIds + keywords 都给", func(d string) map[string]any {
				return map[string]any{"identityId": identityID, "emailId": d,
					"onSuccessUpdateEmail": map[string]any{d: map[string]any{
						"mailboxIds": map[string]any{sent: true}, "keywords": map[string]any{spikeKWKeep: true}}}}
			}, "onSuccessUpdateEmail"},
			{"onSuccessDestroyEmail", func(d string) map[string]any {
				return map[string]any{"identityId": identityID, "emailId": d, "onSuccessDestroyEmail": []any{d}}
			}, "onSuccessDestroyEmail"},
		}
		for _, c := range cascadeCases {
			did := s.createEmail(t, "a10-cascade", s.draftObj(drafts, s.subject("a10-cascade"), rcpt))
			subRes := s.submitOne(t, c.build(did))
			if subRes.isError {
				t.Errorf("%s：EmailSubmission/set 回的是方法层 error %s：%s（实测是方法层 ok + 对象级 notCreated）",
					c.label, subRes.typ, truncate(subRes.desc))
				continue
			}
			nc := spikeObjectError(subRes, "sub")
			if nc.typ == "" {
				t.Errorf("%s：EmailSubmission/set.create 竟然接受了这个级联字段（实测六种写法一律 notCreated invalidProperties）：%s",
					c.label, subRes.brief())
				if sid := spikeCreatedID(subRes, "sub"); sid != "" {
					s.trackSubmission(sid)
				}
				continue
			}
			if nc.typ != "invalidProperties" {
				t.Errorf("%s：失败类型是 %q，实测是 invalidProperties：%s", c.label, nc.typ, truncate(nc.desc))
			}
			if !spikeSameStrings(nc.fields, []string{c.field}) {
				t.Errorf("%s：properties 是 %s，实测只列 [%s] 这一个字段名（与对象在不在、键怎么拼都无关）",
					c.label, spikeJSON(nc.fields), c.field)
			}
			if nc.desc != "Field could not be set." {
				t.Errorf("%s：文案是 %q，实测是 \"Field could not be set.\"：%s", c.label, nc.desc, truncate(nc.desc))
			}
			// 提交被拒，草稿照旧留在 Drafts：级联没有「半个动作」发生。
			after := s.getEmail(t, did, []string{"id", "mailboxIds"})
			if !spikeContains(spikeTrueKeys(after["mailboxIds"]), drafts) {
				t.Errorf("%s 被拒之后草稿 %s 反而离开了 Drafts（实测不动）：%s", c.label, did, spikeJSON(after["mailboxIds"]))
			}
		}

		// ---- 4. 同一批次里「Email/set 建草稿 + EmailSubmission/set 用 #别名 提交」是可行的：被拒的只是级联字段 ----
		{
			draftRes, subRes := s.submitBatch(t, "mixed", s.draftObj(drafts, s.subject("a10-mixed"), rcpt), map[string]any{
				"identityId": identityID, "emailId": "#mixed",
				"onSuccessUpdateEmail": map[string]any{"#mixed": map[string]any{"keywords": map[string]any{spikeKWKeep: true}}},
			})
			if did := spikeCreatedID(draftRes, "mixed"); did == "" {
				t.Errorf("带级联字段的那一批里草稿没建出来（实测 Email/set 照样成功，只有 submission 进 notCreated）：%s", draftRes.brief())
			} else {
				s.track(did)
			}
			nc := spikeObjectError(subRes, "sub")
			if nc.typ == "" || !spikeSameStrings(nc.fields, []string{"onSuccessUpdateEmail"}) {
				t.Errorf("同批 #别名 + 级联字段的形状变了：notCreated=%s（实测 invalidProperties + properties [\"onSuccessUpdateEmail\"]）",
					spikeJSON(subRes.payload["notCreated"]))
			}
			if sid := spikeCreatedID(subRes, "sub"); sid != "" {
				s.trackSubmission(sid)
			}
		}

		// ---- 5. EmailSubmission/get 的投递状态是真的（发信状态界面可以照它显示） ----
		if sid == "" {
			t.Errorf("没有 submission id，投递状态无从判定（前面已判红）")
			return
		}
		var got map[string]any
		for attempt := 0; attempt < 6; attempt++ {
			got = s.getSubmission(t, sid)
			if spikeLen(got["deliveryStatus"]) > 0 {
				break
			}
			time.Sleep(400 * time.Millisecond)
		}
		if ev, _ := got["emailId"].(string); ev != "" && ev != draftID {
			t.Errorf("EmailSubmission/get.emailId = %q，应当等于提交里那个草稿 id %q", ev, draftID)
		}
		if ev, _ := got["identityId"].(string); ev != "" && ev != identityID {
			t.Errorf("EmailSubmission/get.identityId = %q，应当等于用的身份 id %q", ev, identityID)
		}
		if st, _ := got["undoStatus"].(string); st != "final" {
			t.Errorf("EmailSubmission/get.undoStatus = %q，实测是 final（没有撤销窗口）：%s", st, spikeJSON(got))
		}
		ds := spikeMap(got["deliveryStatus"])
		entry, has := ds[rcpt]
		if !has {
			t.Errorf("deliveryStatus 里没有收件人 %s 这一项（实测按收件人地址键，这台机器当场就写了 550）：%s",
				rcpt, spikeJSON(got["deliveryStatus"]))
			return
		}
		item := spikeMap(entry)
		delivered, _ := item["delivered"].(string)
		if delivered == "" {
			t.Errorf("deliveryStatus[%s] 没有 delivered（实测形如 {\"delivered\":\"no\",\"smtpReply\":\"550 …\",\"displayed\":\"unknown\"}）：%s",
				rcpt, spikeJSON(entry))
		}
		if _, has := item["displayed"]; !has {
			t.Errorf("deliveryStatus[%s] 连 displayed 键都没有（实测值为 \"unknown\"）：%s", rcpt, spikeJSON(entry))
		}
		if delivered == "no" {
			if reply, _ := item["smtpReply"].(string); reply == "" {
				t.Errorf("delivered=no 却没有 smtpReply（实测就是拒绝原文，形如 550 5.1.2 Mailbox does not exist.）：%s", spikeJSON(entry))
			}
		}
		t.Logf("投递状态实测：delivered=%q displayed=%v smtpReply=%q（外部可达性与 IP 信誉仍只有部署方能测）",
			delivered, item["displayed"], item["smtpReply"])
	})

	t.Run("A11 编辑草稿：Email/set.update 只认 keywords 与 mailboxIds，内容改动只能 create+destroy 重建", func(t *testing.T) {
		home := s.homeMailbox(t)

		// ---- 1. 内容属性逐个都改不动 ----
		// 实测（正常模式 0.16.26）每个属性单独发都是 notUpdated/invalidProperties，
		// properties 里就是那个属性名本身；而且**一个坏属性会让整条 update 不落**
		// （带 subject 的整张补丁里，连正文都没写进去）。所以「保存草稿」不能是 update。
		contentCases := []struct {
			name   string
			patch  map[string]any
			fields []string
		}{
			{"subject", map[string]any{"subject": "改了的主题"}, []string{"subject"}},
			{"sentAt", map[string]any{"sentAt": time.Now().UTC().Add(-time.Hour).Format(time.RFC3339)}, []string{"sentAt"}},
			{"to", map[string]any{"to": []any{map[string]any{"email": "someone@probe.test"}}}, []string{"to"}},
			{"cc", map[string]any{"cc": []any{map[string]any{"email": "someone@probe.test"}}}, []string{"cc"}},
			{"from", map[string]any{"from": []any{map[string]any{"email": "someone@probe.test", "name": "改过的名字"}}}, []string{"from"}},
			{"inReplyTo", map[string]any{"inReplyTo": []any{"<a11-ref@probe.test>"}}, []string{"inReplyTo"}},
			{"references", map[string]any{"references": []any{"<a11-ref@probe.test>"}}, []string{"references"}},
			{"messageId", map[string]any{"messageId": []any{"<a11-new@probe.test>"}}, []string{"messageId"}},
			{"headers", map[string]any{"headers": map[string]any{"X-A11": []any{"1"}}}, []string{"headers"}},
			{"bodyValues", map[string]any{"bodyValues": map[string]any{"tp1": map[string]any{"value": "只改值"}}}, []string{"bodyValues"}},
			// 实测这条只报 bodyStructure：正文结构是那个「代表属性」，bodyValues 不单独点名。
			{"bodyStructureAndValues", map[string]any{
				"bodyStructure": map[string]any{"type": "multipart/alternative", "subParts": []any{
					map[string]any{"partId": "tp2", "type": "text/plain"},
				}},
				"bodyValues": map[string]any{"tp2": map[string]any{"value": "换了一版正文"}},
			}, []string{"bodyStructure"}},
		}
		for _, c := range contentCases {
			id := s.createEmail(t, "a11-x", s.draftObj(home, s.subject("a11-"+c.name), ""))
			m := s.emailSet(t, map[string]any{"update": map[string]any{id: c.patch}})
			if _, ok := spikeMap(m.payload["updated"])[id]; ok {
				t.Errorf("%s 竟然改得动（实测是整条被拒）：%s", c.name, spikeJSON(m.payload))
				continue
			}
			oe := spikeObjectError(m, id)
			if oe.typ != "invalidProperties" || !spikeSameStrings(oe.fields, c.fields) {
				t.Errorf("%s 的失败形状与实测不符：type=%q fields=%v desc=%q（实测 type=invalidProperties、fields=%v）",
					c.name, oe.typ, oe.fields, truncate(oe.desc), c.fields)
			}
		}

		// 被拒不等于「什么都没发生」——必须证明旧值还在，否则就是静默半写。
		guard := s.createEmail(t, "a11-g", s.draftObj(home, s.subject("a11-guard"), ""))
		gm := s.emailSet(t, map[string]any{"update": map[string]any{guard: map[string]any{
			"subject":  "不该出现的新主题",
			"keywords": map[string]any{spikeKWSeen: true},
		}}})
		if _, ok := spikeMap(gm.payload["updated"])[guard]; ok {
			t.Errorf("混着 subject 的补丁整条落下了（实测是整条不落）：%s", spikeJSON(gm.payload))
		}
		after := s.getEmail(t, guard, []string{"subject", "keywords"})
		if spikeStr(after["subject"]) == "不该出现的新主题" {
			t.Errorf("update 被拒却真的改了主题：%s", spikeJSON(after))
		}
		if spikeHasKeyword(after["keywords"], spikeKWSeen) {
			t.Errorf("update 被拒却真的写了关键字（半写：keywords 落了、subject 没落）：%s", spikeJSON(after["keywords"]))
		}

		// ---- 2. 只有这两个属性可以，而且能同批 ----
		ok1 := s.createEmail(t, "a11-o", s.draftObj(home, s.subject("a11-ok"), ""))
		om := s.emailSet(t, map[string]any{"update": map[string]any{ok1: map[string]any{
			"keywords":   map[string]any{spikeKWSeen: true, spikeKWKeep: true},
			"mailboxIds": map[string]any{home: true},
		}}})
		if _, bad := spikeMap(om.payload["updated"])[ok1]; !bad {
			t.Errorf("keywords+mailboxIds 同批发应该成功（移动与标已读就靠这条）：notUpdated=%s", spikeJSON(om.payload["notUpdated"]))
		}
		om2 := s.getEmail(t, ok1, []string{"keywords", "mailboxIds"})
		if !spikeHasKeyword(om2["keywords"], spikeKWSeen) || !spikeHasKeyword(om2["keywords"], spikeKWKeep) {
			t.Errorf("keywords 同批没都写上：%s", spikeJSON(om2["keywords"]))
		}

		// ---- 3. 重建 = 一批里 create 新的 + destroy 旧的 ----
		oldID := s.createEmail(t, "a11-r", s.draftObj(home, s.subject("a11-rebuild-old"), ""))
		rebuilt := s.draftObj(home, s.subject("a11-rebuild-new"), "")
		rebuilt["keywords"] = map[string]any{spikeKWSeen: false}
		rm := s.emailSet(t, map[string]any{"create": map[string]any{"neu": rebuilt}, "destroy": []any{oldID}})
		newID := spikeCreatedID(rm, "neu")
		if newID == "" {
			t.Fatalf("重建的 create 没拿到新 id：%s", spikeJSON(rm.payload))
		}
		s.track(newID)
		var destroyed []string
		for _, v := range spikeList(rm.payload["destroyed"]) {
			destroyed = append(destroyed, spikeStr(v))
		}
		if !spikeContains(destroyed, oldID) {
			t.Errorf("同一批里的 destroy 没把旧草稿删掉（那就变成两封草稿）：destroyed=%s notDestroyed=%s",
				spikeJSON(rm.payload["destroyed"]), spikeJSON(rm.payload["notDestroyed"]))
		}
		// 这里不能走 s.getEmail（读不到就 Fatalf）：销毁后「读不回来」才是想要的结果。
		gone := s.call1(t, spikeMailUsing, "Email/get", map[string]any{
			"accountId": s.accountID, "ids": []string{oldID}, "properties": []string{"subject"},
		}, "a11-gone")
		if !spikeEmpty(gone.payload["list"]) {
			t.Errorf("destroy 之后旧草稿还读得回来（destroyed 只是回执，不能当真）：%s", spikeJSON(gone.payload["list"]))
		}
		ni := s.getEmail(t, newID, []string{"subject", "size", "textBody"})
		if spikeStr(ni["subject"]) == "" || spikeInt(ni["size"]) < 500 {
			t.Errorf("重建出来的这封不像带了正文：%s", spikeJSON(ni))
		}

		// ---- 4. 回复关系：create 的 inReplyTo/references 会写进 MIME 头，但服务器不据此成链 ----
		rootID := s.createEmail(t, "a11-root", s.draftObj(home, s.subject("a11-thread-root"), ""))
		rootFull := s.getEmail(t, rootID, []string{"messageId", "threadId"})
		msgIDs := spikeList(rootFull["messageId"])
		mid := ""
		if len(msgIDs) > 0 {
			mid = spikeStr(msgIDs[0])
		}
		if mid == "" {
			t.Fatalf("根邮件没有 messageId，没法测引用：%s", spikeJSON(rootFull))
		}
		reply := s.draftObj(home, s.subject("a11-thread-reply"), "")
		reply["inReplyTo"] = []any{mid}
		reply["references"] = []any{mid}
		replyID := s.createEmail(t, "a11-reply", reply)
		rf := s.getEmail(t, replyID, []string{"blobId", "inReplyTo", "references", "threadId"})
		raw := s.downloadBody(t, spikeStr(rf["blobId"]), "application/octet-stream")
		if !strings.Contains(raw, "In-Reply-To: <"+mid+">") || !strings.Contains(raw, "References: <"+mid+">") {
			t.Errorf("create 给的 inReplyTo/references 没写进 MIME 头（收件端的邮件客户端就是靠这两个头成链的）：%s", truncate(raw))
		}
		if spikeLen(rf["inReplyTo"]) == 0 || spikeLen(rf["references"]) == 0 {
			// 客户端建树靠这两个字段（threads.ts 按 references/inReplyTo 串父子）
			t.Errorf("inReplyTo/references 读不回来（列表的线程分组就没依据了）：%s", spikeJSON(rf))
		}
		if spikeStr(rf["threadId"]) == spikeStr(rootFull["threadId"]) {
			t.Errorf("服务器这次把回复与根邮件放进了同一个 threadId（实测是各给各的）："+
				"root=%s reply=%s —— 如果这条变红，说明上游开始成链了，"+
				"前端 threads.ts 里「按引用合并线程组」的那一步可以简化，但要先确认存量数据",
				spikeStr(rootFull["threadId"]), spikeStr(rf["threadId"]))
		}
		t.Logf("实测：JMAP 建出来的回复各自成线程（root.threadId=%s reply.threadId=%s），"+
			"所以列表的线程分组必须按 references/inReplyTo 自己合并，不能只信 threadId",
			spikeStr(rootFull["threadId"]), spikeStr(rf["threadId"]))
	})

	// 4) 剩下的必须由人在目标网络里验的项。A9（正文读写）与 A10（发信链路与级联）已经在
	//    正常模式、完成 bootstrap、有真实邮箱账号的 0.16.26 上判定过了，不再挂在「未确认」里。
	for _, item := range []string{
		"出站 25 端口真实可达性与 IP 段信誉（只有部署方能在目标网络里测；本机只能看到 SMTP 真的尝试了并拿到 550）",
		fmt.Sprintf("A10 的形状判定需要显式开投信：NEXADMIN_MAIL_SPIKE_SEND=1（本机身份=%v，判定值=%s）",
			s.hasIdentity, s.identityWhy),
	} {
		t.Logf("仍未确认：%s", item)
	}
	t.Log("已实测：管理面走 /jmap/ 且 x: 形状、数据面只认 Basic、EmailSubmission 可用、正文写入用 subParts、" +
		"正文读取只能按部件 blobId 下载、preview 可用、提交级联字段一律被拒、" +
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
	uploadURL   string // session 的 uploadUrl 模板（附件与二进制部件要先拿到真 blob）
	download    string // session 的 downloadUrl 模板（这台服务器上读正文只认它）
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
// 早期那台探针实例的搜索/解析链是坏的（它自己的日志写 Account ID must be specified before other filters），
// A1/A2 据此把「真的能查出结果」那半条降级为 Logf，而不是假装通过。
// 注意：**在这两台机器之间，坏实例的观测曾被当成服务器行为写进文档**（preview、bodyValues、级联），
// 现在 A9/A10 与 README 都已按正常模式实例的实测改正；坏实例只该影响判定宽度，不该产出结论。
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
// 卡在 bootstrap 模式的实例，唯一账号没有邮件地址 → 建不出 Identity（E-mail address not configured），
// 发信链路整条跑不通，A10 据此 Skipf 并写清「跳过 ≠ 通过」。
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

// firstIdentity 取本账号第一个身份的 id 与邮件地址（实测 Identity/get 会把主地址与每个别名各回成一个身份）。
func (s *spike) firstIdentity(t *testing.T) (string, string) {
	t.Helper()
	m := s.call1(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, "Identity/get",
		map[string]any{"accountId": s.accountID, "properties": []string{"id", "email", "name"}}, "ident1")
	if m.isError {
		t.Fatalf("Identity/get 报错 %s：%s", m.typ, truncate(m.desc))
	}
	list := spikeList(m.payload["list"])
	if len(list) == 0 {
		t.Fatalf("探测说有身份，这里却空了（前提不成立）：%s", m.brief())
	}
	first := spikeMap(list[0])
	id, _ := first["id"].(string)
	email, _ := first["email"].(string)
	if id == "" {
		t.Fatalf("Identity 里没有 id：%s", spikeJSON(first))
	}
	return id, email
}

// homeMailbox 取本账号的收件箱 id（不硬编码：换一台机器 id 不一定是 a）。
func (s *spike) homeMailbox(t *testing.T) string {
	return s.mailboxWithRole(t, "inbox")
}

// mailboxWithRole 按 role 找邮箱（inbox / drafts / sent …）。发信那条闸门要知道草稿箱与已发送箱的 id，
// 而这两个 id 在不同机器上都不一定是 d 与 e，所以一律现查。
func (s *spike) mailboxWithRole(t *testing.T, role string) string {
	t.Helper()
	if role == "inbox" && s.inbox != "" {
		return s.inbox
	}
	m := s.call1(t, spikeMailUsing, "Mailbox/get",
		map[string]any{"accountId": s.accountID, "properties": []string{"id", "role", "name"}}, "mbx-"+role)
	if m.isError {
		t.Fatalf("Mailbox/get 报错 %s：%s", m.typ, truncate(m.desc))
	}
	for _, v := range spikeList(m.payload["list"]) {
		mb := spikeMap(v)
		if mb["role"] == role {
			if id, _ := mb["id"].(string); id != "" {
				if role == "inbox" {
					s.inbox = id
				}
				return id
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

// getEmailArgs 是 Email/get 的任意取法（extra 直接并进参数：properties / fetchBodyValues / maxBodyValueBytes）。
func (s *spike) getEmailArgs(t *testing.T, id string, extra map[string]any) map[string]any {
	t.Helper()
	args := map[string]any{"accountId": s.accountID, "ids": []string{id}}
	for k, v := range extra {
		args[k] = v
	}
	m := s.call1(t, spikeMailUsing, "Email/get", args, "getx-"+id)
	if m.isError {
		t.Fatalf("Email/get %s（参数 %s）报错 %s：%s", id, spikeJSON(extra), m.typ, truncate(m.desc))
	}
	list := spikeList(m.payload["list"])
	if len(list) == 0 {
		t.Fatalf("Email/get %s 没读到（notFound=%s）", id, spikeJSON(m.payload["notFound"]))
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

// tryCreate 建一封邮件，但**不**在失败时 Fatalf：负向探针（假 blobId、顶层 blobId）要看的是 notCreated 的形状。
// 成功的那条要自己 track，别让它在别人实例上留垃圾。
func (s *spike) tryCreate(t *testing.T, alias string, obj map[string]any) spikeMethod {
	t.Helper()
	return s.call1(t, spikeMailUsing, "Email/set",
		map[string]any{"accountId": s.accountID, "create": map[string]any{alias: obj}}, "c-"+alias)
}

// uploadBlob 上传一个真 blob（附件与二进制的正文部件必须引用它），返回 blobId 与 size。
func (s *spike) uploadBlob(t *testing.T, content, contentType string) (string, int64) {
	t.Helper()
	u := Expand(strings.ReplaceAll(s.uploadURL, "{accountId}", s.accountID), nil)
	req, err := http.NewRequest(http.MethodPost, u, strings.NewReader(content))
	if err != nil {
		t.Fatalf("构造上传请求失败: %v", err)
	}
	req.Header.Set("Authorization", basicHeader(s.cred))
	req.Header.Set("Content-Type", contentType)
	res, err := s.hc.Do(req)
	if err != nil {
		t.Fatalf("上传 blob 失败: %v", err)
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
	return uploaded.BlobID, uploaded.Size
}

// downloadBody 按 session 的 downloadUrl 模板下载一个 blob。实测两种用法：
// 邮件的 blobId 拿到整封 MIME；**部件自己的 blobId + accept=该部件 type 直接拿到该部件正文**。
// 非 200 一律 Fatalf：这条路是这台服务器上读正文的唯一出路，读不到就是事实变了。
func (s *spike) downloadBody(t *testing.T, blobID, accept string) string {
	t.Helper()
	if blobID == "" {
		t.Fatalf("要下载 blob 但没有 blobId（accept=%s）", accept)
	}
	u := Expand(s.download, map[string]string{
		"accountId": s.accountID, "blobId": blobID, "type": accept, "name": "spike.bin",
	})
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		t.Fatalf("构造下载请求失败: %v", err)
	}
	req.Header.Set("Authorization", basicHeader(s.cred))
	res, err := s.hc.Do(req)
	if err != nil {
		t.Fatalf("下载 blob %s 失败（模板 %q 展开后是 %q）: %v", spikeShort(blobID), s.download, u, err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("下载 blob %s（accept=%s）状态 %d: %s", spikeShort(blobID), accept, res.StatusCode, truncate(string(body)))
	}
	return string(body)
}

// queryFilter 跑一条带 filter 的 Email/query（算总数）。**不**在方法层报错时 Fatalf，交给调用方判。
func (s *spike) queryFilter(t *testing.T, filter map[string]any) ([]string, int, spikeMethod) {
	t.Helper()
	m := s.call1(t, spikeMailUsing, "Email/query", map[string]any{
		"accountId": s.accountID, "filter": filter, "calculateTotal": true, "limit": 50,
	}, "q")
	ids := make([]string, 0, spikeLen(m.payload["ids"]))
	for _, v := range spikeList(m.payload["ids"]) {
		if id, ok := v.(string); ok {
			ids = append(ids, id)
		}
	}
	total, _ := m.payload["total"].(float64)
	return ids, int(total), m
}

// submitBatch 一批两发：Email/set 建草稿（别名 draftAlias）+ EmailSubmission/set 提交（别名固定 sub）。
// 实测 create.emailId:"#别名" 这条路本身可用，被拒的只是级联字段。
func (s *spike) submitBatch(t *testing.T, draftAlias string, draftObj map[string]any, subCreate map[string]any) (spikeMethod, spikeMethod) {
	t.Helper()
	_, raw, ms := s.call(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, []any{
		[]any{"Email/set", map[string]any{
			"accountId": s.accountID,
			"create":    map[string]any{draftAlias: draftObj},
		}, "draft"},
		[]any{"EmailSubmission/set", map[string]any{
			"accountId": s.accountID,
			"create":    map[string]any{"sub": subCreate},
		}, "sub"},
	})
	draftRes, ok1 := spikeFind(ms, "draft")
	subRes, ok2 := spikeFind(ms, "sub")
	if !ok1 || !ok2 {
		t.Fatalf("一批两发的响应没解析出 draft/sub 两条：%s", truncate(raw))
	}
	return draftRes, subRes
}

// submitOne 只发一条 EmailSubmission/set（草稿已在上一请求里建好，这里按真实 id 引用）。
func (s *spike) submitOne(t *testing.T, subCreate map[string]any) spikeMethod {
	t.Helper()
	return s.call1(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, "EmailSubmission/set",
		map[string]any{"accountId": s.accountID, "create": map[string]any{"sub": subCreate}}, "sub-one")
}

// getSubmission 读一条投递记录（投递状态、undoStatus 都在这里面）。
func (s *spike) getSubmission(t *testing.T, id string) map[string]any {
	t.Helper()
	m := s.call1(t, []string{spikeCoreURN, spikeMailURN, spikeSubmitURN}, "EmailSubmission/get", map[string]any{
		"accountId":  s.accountID,
		"ids":        []string{id},
		"properties": []string{"id", "emailId", "identityId", "threadId", "undoStatus", "deliveryStatus", "sendAt"},
	}, "sub-get")
	if m.isError {
		t.Fatalf("EmailSubmission/get %s 报错 %s：%s", id, m.typ, truncate(m.desc))
	}
	list := spikeList(m.payload["list"])
	if len(list) == 0 {
		t.Fatalf("EmailSubmission/get %s 没读到（notFound=%s）", id, spikeJSON(m.payload["notFound"]))
	}
	e, _ := list[0].(map[string]any)
	return e
}

// draftObj 是发信链路的草稿夹具：放进指定邮箱（实测草稿箱）、带收件人、正文用**实测有效的 subParts 写法**。
// 不再复刻 web/src/pages/mail/draft.ts 的 parts + blobId:partId —— A9 已经证明那个形状建出来是空身体。
func (s *spike) draftObj(box, subj, rcpt string) map[string]any {
	obj := map[string]any{
		"mailboxIds": map[string]any{box: true},
		"keywords":   map[string]any{spikeKWSeen: false},
		"subject":    subj,
		"sentAt":     time.Now().UTC().Format(time.RFC3339),
		"bodyStructure": map[string]any{"type": "multipart/alternative", "subParts": []any{
			map[string]any{"partId": "tp1", "type": "text/plain"},
			map[string]any{"partId": "hp1", "type": "text/html"},
		}},
		"bodyValues": map[string]any{
			"tp1": map[string]any{"value": "spike plain body: " + subj},
			"hp1": map[string]any{"value": "<p>spike html body: " + subj + "</p>"},
		},
	}
	if rcpt != "" {
		obj["to"] = []any{map[string]any{"email": rcpt}}
	}
	return obj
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

// spikeBodyPart 是 Email/get 读回来的一个正文部件。实测这台服务器只在这里给正文的入口：
// bodyValues 永远是 {}，正文要拿 blobId 去 download。
type spikeBodyPart struct {
	partID string
	blobID string
	typ    string
	size   int
}

func spikeBodyParts(v any) []spikeBodyPart {
	out := make([]spikeBodyPart, 0, spikeLen(v))
	for _, item := range spikeList(v) {
		m := spikeMap(item)
		out = append(out, spikeBodyPart{
			partID: spikeStr(m["partId"]),
			blobID: spikeStr(m["blobId"]),
			typ:    spikeStr(m["type"]),
			size:   spikeInt(m["size"]),
		})
	}
	return out
}

// spikeObjectError 取 set 响应里 notCreated/notUpdated/notDestroyed 某个别名的错误记录。
// 返回值的 typ 为空表示「没有这条错误记录」——负向探针据此判「服务器不再拒绝这个写法」。
func spikeObjectError(m spikeMethod, alias string) spikeObjectErr {
	for _, key := range []string{"notCreated", "notUpdated", "notDestroyed"} {
		entry, ok := spikeMap(m.payload[key])[alias]
		if !ok {
			continue
		}
		e := spikeMap(entry)
		typ, _ := e["type"].(string)
		desc, _ := e["description"].(string)
		out := spikeObjectErr{typ: typ, desc: desc}
		for _, p := range spikeList(e["properties"]) {
			if s, ok := p.(string); ok {
				out.fields = append(out.fields, s)
			}
		}
		return out
	}
	return spikeObjectErr{}
}

type spikeObjectErr struct {
	typ    string
	desc   string
	fields []string
}

func spikeCreatedID(m spikeMethod, alias string) string {
	v, ok := m.mapAt("created")[alias]
	if !ok {
		return ""
	}
	return spikeStr(spikeMap(v)["id"])
}

func spikeStr(v any) string {
	s, _ := v.(string)
	return s
}

func spikeInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case int64:
		return int(x)
	}
	return 0
}

// spikeShort 用于把 blobId 之类又长又随机的值放进错误信息（不把整串噪声糊在断言上）。
func spikeShort(s string) string {
	if len(s) <= 12 {
		return s
	}
	return s[:12] + "…"
}

func spikeContains(hay []string, needle string) bool {
	for _, v := range hay {
		if v == needle {
			return true
		}
	}
	return false
}

func spikeSameStrings(got []string, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// spikeKeys 打印响应里出现的键（判断「这个属性到底给不给」最直接的办法）。
func spikeKeys(m map[string]any) string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return strings.Join(out, ",")
}

func spikeKeysSorted(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// spikeBoundaryCount 数 MIME 里**不同**的 boundary（嵌套 multipart 每层一个）。
// 只剩一对闭合边界 = 一个部件都没写进去，这正是 `parts:` 写法的样子。
func spikeBoundaryCount(mime string) int {
	seen := map[string]bool{}
	for _, line := range strings.Split(strings.ReplaceAll(mime, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "--") {
			continue
		}
		tok := strings.TrimSuffix(strings.TrimPrefix(line, "--"), "--")
		if tok == "" {
			continue
		}
		seen[tok] = true
	}
	return len(seen)
}

func spikeJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf("<无法序列化 %T>", v)
	}
	return string(b)
}
