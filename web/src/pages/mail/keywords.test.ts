/**
 * keywords.ts 的自检：JMAP 关键字键名、「挑哪个账号」的规则与列表摘要。
 * 运行：cd web && node --test src/pages/mail/
 *
 * 这条闸是给真实缺陷补的：`keywords['\Flagged']` 在 JS 里等于 `keywords['Flagged']`
 * （单反斜杠转义被吃掉），而 JMAP 下发的键名是 `\Flagged`，于是标星/已回复/已转发
 * 三个标签永远不显示，而且 mock 与真后端都不会因此报错。
 * 摘要那几条同理：`preview` 不是 JMAP 的 Email 属性，界面上「有内容」可能其实来自
 * 收件人字段——只有纯函数测试能盯住「摘要只能从正文前缀来」这条约束。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { applyKeywords, chooseMailAccount, createdIdOf, dataPlaneFailureText, destroyOutcome, failedUpdateIds, unreadDeltaByMailbox, deliverySummary, exceedsAttachmentLimit, firstUsableAccount, hasKeyword, isFlagged, isUnread, keywordsLabel, KW_FLAGGED, KW_SEEN, REASON_KEYS, reasonKey, sessionHasCapability, setWriteFailed, snippetFrom, vacationSetOutcome, type DataPlaneErrorLike } from './keywords.ts'

const idt = (k: string) => k

test('JMAP 键名带反斜杠：\\Flagged 才认，写成 Flagged 不算（防转义被吃掉）', () => {
  const labels = keywordsLabel({ '\\Flagged': true, '\\Answered': true, '\\Forwarded': true }, idt)
  assert.deepEqual(labels, ['mail.tag.flagged', 'mail.tag.answered', 'mail.tag.forwarded'])

  // 少了那个反斜杠就一个都不该命中 —— 这条就是当初的 bug 本身
  assert.deepEqual(keywordsLabel({ 'Flagged': true, 'Answered': true, 'Forwarded': true } as never, idt), [])
  assert.deepEqual(keywordsLabel(undefined, idt), [])
  assert.deepEqual(keywordsLabel({ '$junk': true }, idt), ['mail.tag.junk'])
})

test('未读与标星判定只看 \\Seen / \\Flagged 两个真键', () => {
  assert.equal(isUnread({ keywords: { '\\Seen': true } } as never), false)
  assert.equal(isUnread({ keywords: { 'Seen': true } } as never), true)
  assert.equal(isUnread({} as never), true)
  assert.equal(isUnread(undefined), false)
  assert.equal(isFlagged({ keywords: { '\\Flagged': true } } as never), true)
  assert.equal(isFlagged({ keywords: { '\\Flagged': false } } as never), false)
})

test('能力判定按精确键名，不做前缀匹配', () => {
  const s = (caps: Record<string, unknown>) => ({ capabilities: caps } as never)
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:vacationresponse': {} }), 'urn:ietf:params:jmap:vacationresponse'), true)
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:mail': {} }), 'urn:ietf:params:jmap:vacationresponse'), false)
  // 前缀陷阱：只有 :mail 时不能算支持 :mail-xxx
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:mail': {} }), 'urn:ietf:params:jmap:mail-extended'), false)
  assert.equal(sessionHasCapability(undefined, 'urn:ietf:params:jmap:mail'), false)
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:mail': {} }), ''), false)
})

test('firstUsableAccount 跳过没开通的行，不看列表第一位', () => {
  const mk = (id: string, acc: string, provisioned: boolean) =>
    ({ id, email: `${id}@x.test`, stalwartAccountId: acc, provisioned, displayName: id, quotaMb: 0, status: '1' })

  assert.equal(firstUsableAccount([mk('a', '', false), mk('b', 'prin-b', false), mk('c', 'prin-c', true)])?.id, 'c')
  // 有账号 id 但 provisioned=false（台账里还没有凭据）不能选
  assert.equal(firstUsableAccount([mk('b', 'prin-b', false)]), undefined)
  // provisioned=true 却没有账号 id 是脏数据，同样不能选
  assert.equal(firstUsableAccount([mk('d', '', true)]), undefined)
  assert.equal(firstUsableAccount([]), undefined)
  assert.equal(firstUsableAccount(undefined), undefined)
})

test('附件只在知道上限时本地拦，不知道就交给代理拒', () => {
  const MB = 1024 * 1024
  assert.equal(exceedsAttachmentLimit(26 * MB, 25 * MB), true)
  // 边界：正好等于上限要放行（代理也是「大于才拒」，前端不许比代理更严）
  assert.equal(exceedsAttachmentLimit(25 * MB, 25 * MB), false)
  assert.equal(exceedsAttachmentLimit(24 * MB, 25 * MB), false)
  // 老后端没下发上限：不许自己编一个数字把人拦下
  assert.equal(exceedsAttachmentLimit(500 * MB, undefined), false)
  assert.equal(exceedsAttachmentLimit(500 * MB, 0), false)
})

test('休假回复写入的成败按实测形状判：updated 的键在不在，不是值真不真', () => {
  // 实测成功形态（Stalwart 0.16.26）：updated:{singleton:null}
  assert.deepEqual(vacationSetOutcome({ updated: { singleton: null } }, 'singleton'), { ok: true, id: 'singleton' })
  // 真值判断会把这条成功读成失败，所以这里必须仍然 ok
  assert.equal(vacationSetOutcome({ updated: { singleton: null } }, 'singleton').ok, true)
  // 对象级失败：方法 ok，原因在 notUpdated 里 —— 必须判失败
  assert.equal(vacationSetOutcome({ updated: {}, notUpdated: { singleton: { type: 'invalidProperties' } } }, 'singleton').ok, false)
  // 什么都没回（只回 newState）同样算失败：不许把「没报错」当成「写进去了」
  assert.equal(vacationSetOutcome({}, 'singleton').ok, false)
  // 首轮没有既有 id：走 create，created 的键是调用点给的别名 'vacation'，值里才带真 id
  assert.deepEqual(vacationSetOutcome({ created: { vacation: { id: 'singleton' } } }, null), { ok: true, id: 'singleton' })
  assert.equal(vacationSetOutcome({ created: {}, notCreated: { vacation: { type: 'serverNotConfigured' } } }, null).ok, false)
  assert.equal(vacationSetOutcome({ created: {} }, null).ok, false)
})

test('JMAP 写操作：没抛错不等于写进去了', () => {
  // create 成功：created 里有这个别名（值长什么样不管）
  assert.equal(setWriteFailed({ created: { submission: { id: 's1' } } }, 'submission', 'create').failed, false)
  // create 被拒：方法 ok，原因在 notCreated 里 —— 必须判失败，并且把原因带出来
  const denied = setWriteFailed({ created: {}, notCreated: { submission: { type: 'invalidProperties' } } }, 'submission', 'create')
  assert.equal(denied.failed, true)
  assert.equal(denied.reason, 'invalidProperties')
  // 什么都没回（只有 newState）也算失败：不给「静默没保存」留活路
  assert.equal(setWriteFailed({}, 'draft-1', 'create').failed, true)
  // created 里只有**别人的**别名：这次写没落地，不能因为「created 非空」就放行
  assert.equal(setWriteFailed({ created: { 'other-alias': { id: 'e9' } } }, 'draft-1', 'create').failed, true)
  assert.equal(setWriteFailed({ created: { 'draft-1': { id: 'e9' } } }, 'draft-1', 'create').failed, false)
})

test('createdIdOf：键在但抠不出 id 也算失败（否则草稿会重复创建）', () => {
  assert.deepEqual(createdIdOf({ created: { d1: { id: 'em-1' } } }, 'd1'), { ok: true, id: 'em-1' })
  assert.deepEqual(createdIdOf({ created: { d1: 'em-2' } }, 'd1'), { ok: true, id: 'em-2' })
  assert.equal(createdIdOf({ created: { d1: null } }, 'd1').ok, false)
  assert.equal(createdIdOf({ created: { d1: {} } }, 'd1').ok, false)
  assert.equal(createdIdOf({ created: { other: { id: 'x' } } }, 'd1').ok, false)
  assert.equal(createdIdOf({ created: { d1: { id: '' } } }, 'd1').ok, false)
  const denied = createdIdOf({ created: {}, notCreated: { d1: { type: 'invalidProperties' } } }, 'd1')
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'invalidProperties')
  // update：实测成功形态是 updated:{<id>:null}，值为 null 仍是成功
  assert.equal(setWriteFailed({ updated: { 'e1': null } }, 'e1', 'update').failed, false)
  assert.equal(setWriteFailed({ updated: {}, notUpdated: { e1: { type: 'ifInStateMismatch' } } }, 'e1', 'update').failed, true)
  assert.equal(setWriteFailed({}, 'e1', 'update').failed, true)
})

test('边界：别人的失败不算到我头上，脏数据不放行', () => {
  // 批量写里 notUpdated 只有别的 id：本次的键在 updated 里 ⇒ 本次成功
  assert.equal(setWriteFailed({ updated: { e1: null }, notUpdated: { e2: { type: 'serverUnavailable' } } }, 'e1', 'update').failed, false)
  // 本次的键两处都没有 ⇒ 没有写入证据，仍算失败
  assert.equal(setWriteFailed({ updated: {}, notUpdated: { e2: {} } }, 'e1', 'update').failed, true)
  // alias 缺失时不擅自判定
  assert.equal(setWriteFailed({ notUpdated: { e2: {} } }, null, 'update').failed, false)

  // VacationResponse：别人的键不影响本次判定
  assert.equal(vacationSetOutcome({ updated: { singleton: null }, notUpdated: { other: {} } }, 'singleton').ok, true)
  assert.equal(vacationSetOutcome({ updated: {}, notUpdated: { singleton: { type: 'invalidProperties' } } }, 'singleton').ok, false)

  // 上限为负/NaN 属于配置坏掉，此时不许前端替代理做主
  assert.equal(exceedsAttachmentLimit(1024, -1), false)
  assert.equal(exceedsAttachmentLimit(Number.NaN, 1024), false)

  // 只填空白的 accountId 是脏数据：不能当可用行（否则进页面就是一片 403）
  const dirty = { id: '1', email: 'a@x.test', stalwartAccountId: '   ', provisioned: true, displayName: '', quotaMb: 0, status: '1' }
  assert.equal(firstUsableAccount([dirty]), undefined)
})

test('数据面读取失败必须说清是哪一种失败，不许回一句「这里空空如也」', () => {
  const t = (k: string) => `K:${k}`
  // 核心不变式：任何分支都要给出**非空**的一句话。返回空串就等于把这次的修复又吃掉。
  const probes: Array<[string, DataPlaneErrorLike | null | undefined]> = [
    ['没有 error', undefined],
    ['null', null],
    ['403 且带服务端句子', { status: 403, message: '这个账号还没绑定邮箱，请联系管理员开通' }],
    ['403 但 message 是 raw key', { status: 403, message: 'error.forbidden' }],
    ['403 但 message 是 JMAP 机器名', { status: 403, message: 'unsupportedFilter' }],
    ['403 且 message 空', { status: 403, message: '   ' }],
    ['网络失败 -1', { status: -1, message: 'fetch failed' }],
    ['没有 status 只有 code 500', { code: 500 }],
    ['502', { status: 502 }],
    ['400 带人话', { status: 400, message: '请求的参数邮件服务器不接受' }],
    ['400 带机器名', { status: 400, message: 'invalidArguments' }],
  ]
  const keys = new Set<string>()
  for (const [label, err] of probes) {
    const out = dataPlaneFailureText(err, t)
    assert.notEqual(out, '', `${label}：给出了空文案，界面又会变成看不懂的空白`)
    if (out.startsWith('K:')) keys.add(out.slice(2))
  }

  // 服务端那句比任何通用文案都具体（no_mailbox_bound 就是靠它给出下一步），能安全引用就用它
  assert.equal(
    dataPlaneFailureText({ status: 403, message: '这个账号还没绑定邮箱，请联系管理员开通' }, t),
    '这个账号还没绑定邮箱，请联系管理员开通',
  )
  // 但「长得像 key/机器名」的绝不允许贴上界面——这正是本函数存在的理由之一
  assert.equal(dataPlaneFailureText({ status: 403, message: 'error.forbidden' }, t), 'K:mail.list.forbidden')
  assert.equal(dataPlaneFailureText({ status: 403, message: 'unsupportedFilter' }, t), 'K:mail.list.forbidden')
  // status 优先于 code：两者都有时按 status 判，否则 JMAP problem（code 500、status 403）会被误报成「服务不可用」
  assert.equal(dataPlaneFailureText({ status: 403, code: 500 }, t), 'K:mail.list.forbidden')
  assert.equal(dataPlaneFailureText({ status: -1 }, t), 'K:mail.list.networkFailed')
  assert.equal(dataPlaneFailureText({ code: 500 }, t), 'K:mail.list.unavailable')
  assert.equal(dataPlaneFailureText(undefined, t), 'K:mail.list.failed')

  // 用到的每个 key 必须在两份字典里都有人话翻译。
  // 这里刻意从**上面的探针里收集** key，而不是另抄一份清单：清单是第二份拷贝,
  // 少抄一项就变成假闸（本项目今天已经为此红过一次）。
  assert.ok(keys.size >= 4, `分支覆盖太少，只收集到 ${keys.size} 个 key`)
  for (const lang of ['zh-CN', 'en-US']) {
    const doc = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf8')) as Record<string, unknown>
    const list = (doc.mail as Record<string, unknown>).list as Record<string, unknown>
    for (const key of keys) {
      const leaf = key.split('.').slice(2).join('.')
      const text = list?.[leaf]
      assert.equal(typeof text, 'string', `${lang} 缺 mail.list.${leaf}`)
      assert.ok((text as string).trim().length > 0, `${lang} 的 mail.list.${leaf} 是空的`)
      // 这种文案的用途是告诉用户下一步，必须提到「刷新」或「管理员」之一
      assert.ok(/刷新|管理员|Refresh|administrator/.test(text as string), `${lang} 的 mail.list.${leaf} 没给出下一步`)
    }
  }
})

test('JMAP 失败原因要翻成人话，而且翻出来的 key 两份字典里都真的存在', () => {
  // 界面上原先贴的是机器名（发送失败：invalidResultReference），用户读不懂。
  const known: Array<[string, string]> = [
    ['stateMismatch', 'mail.reason.stateMismatch'],
    ['unsupportedFilter', 'mail.reason.unsupportedFilter'],
    ['invalidProperties', 'mail.reason.invalidProperties'],
    ['invalidResultReference', 'mail.reason.invalidReference'],
    ['notFound', 'mail.reason.notFound'],
    ['serverUnavailable', 'mail.reason.serverUnavailable'],
    ['jmap/set-failed', 'mail.reason.setFailed'],
  ]
  for (const [reason, key] of known) assert.equal(reasonKey(reason), key, `${reason} 应映射到 ${key}`)

  // 大小写不认就等于白做：真机的 type 是小写开头驼峰，我们自己抛的带 - 和 /
  assert.equal(reasonKey('StateMismatch'), 'mail.reason.stateMismatch')
  assert.equal(reasonKey('  notFound  '), 'mail.reason.notFound')
  // 认不出的必须走 other（它带 {{reason}} 回显，排查线索不丢），空的走 unknown
  assert.equal(reasonKey('someBrandNewProblem'), 'mail.reason.other')
  assert.equal(reasonKey(''), 'mail.reason.unknown')
  assert.equal(reasonKey(null), 'mail.reason.unknown')
  assert.equal(reasonKey(undefined), 'mail.reason.unknown')

  // 最要紧的一条：映射表里的每个 key 必须在两份字典里都存在。
  // 少一个 key 的界面表现是「把 key 本身印给用户」，比贴机器名还糟，而 tsc/eslint 一律不会报。
  const groups = ['zh-CN', 'en-US'].map((lang) => {
    const doc = JSON.parse(readFileSync(new URL(`./locales/${lang}.json`, import.meta.url), 'utf8')) as Record<string, unknown>
    const reason = (doc.mail as Record<string, unknown>)?.reason as Record<string, unknown> | undefined
    assert.ok(reason, `${lang}.json 缺少 mail.reason 组`)
    return { lang, reason }
  })
  const keys = [...new Set([...Object.values(REASON_KEYS), 'mail.reason.other', 'mail.reason.unknown'])]
  for (const { lang, reason } of groups) {
    for (const key of keys) {
      const leaf = key.split('.').slice(2).join('.')
      const text = reason?.[leaf]
      assert.equal(typeof text, 'string', `${lang} 缺 mail.reason.${leaf}`)
      assert.ok((text as string).trim().length > 0, `${lang} 的 mail.reason.${leaf} 是空的`)
    }
    // other 必须真的带占位符，否则未知原因会被彻底吞掉
    assert.ok(String(groups.find((g) => g.lang === lang)?.reason?.other).includes('{{reason}}'), `${lang} 的 other 少了 {{reason}}`)
  }
})

test('读侧认服务器实际存的 $seen/$flagged（实测写 \Seen 读回 $seen）', () => {
  // 真机读回来的形状：系统关键字是 $xxx。只认 \Seen 的话每封信都判成未读。
  const stored = { id: 'e1', keywords: { $seen: true, $flagged: true } }
  assert.equal(isUnread(stored), false, '$seen 必须算已读')
  assert.equal(isFlagged(stored), true, '$flagged 必须算标星')
  // 规范形状同样要认（别的实现/别的版本可能原样回传）
  assert.equal(isUnread({ id: 'e2', keywords: { [KW_SEEN]: true } }), false)
  assert.equal(isFlagged({ id: 'e3', keywords: { [KW_FLAGGED]: true } }), true)
  // 两种名字都没有才是真未读 / 没标星——这条是上面两条的靶子：
  // 若把 hasKeyword 写成「键存在就算」，这里必须红。
  assert.equal(isUnread({ id: 'e4', keywords: { $seen: false, [KW_SEEN]: false } }), true)
  assert.equal(isFlagged({ id: 'e5', keywords: { $seen: true } }), false)
  assert.equal(hasKeyword(undefined, KW_SEEN), false)
  assert.equal(hasKeyword({ $JmapDraft: true }, KW_SEEN), false)
})

test('写关键字必须发完整表：只发改动的那一个键会把它的关键字洗掉（实测服务器是整体替换）', () => {
  // 底子是服务器存过的 $xxx 形式
  const current = { $seen: true, $flagged: true, $custom: true }

  const seenOnly = applyKeywords(current, { [KW_SEEN]: false })
  // 取消已读：标星与自定义关键字必须原样还在，而 \Seen 要**显式发 false**
  assert.deepEqual(seenOnly, { [KW_SEEN]: false, [KW_FLAGGED]: true, $custom: true })
  // 反向的靶子：如果实现退化成「直接发 patch」，标星就没了——这条会红
  assert.equal(seenOnly[KW_FLAGGED], true)

  const unflag = applyKeywords(current, { [KW_FLAGGED]: false })
  assert.deepEqual(unflag, { [KW_SEEN]: true, [KW_FLAGGED]: false, $custom: true })

  // 加标星时不能顺手把已读抹掉
  assert.deepEqual(applyKeywords({ $seen: true }, { [KW_FLAGGED]: true }), { [KW_SEEN]: true, [KW_FLAGGED]: true })

  // 删除必须显式发 false，不能靠省略：省略在替换语义下是删，在规范合并语义下是「保持原样」，
  // 含义正好相反。只发 true 的表等于把正确性押在厂商实现不走规范这条偏路上。
  const removalIsExplicit = applyKeywords({ $seen: true, $flagged: true }, { [KW_SEEN]: false })
  assert.equal(removalIsExplicit[KW_SEEN], false, '被取消的关键字必须以 false 出现在表里')
  assert.ok(KW_SEEN in removalIsExplicit, '不许用「省略键」表达删除')

  // $xxx 归一回 \Xxx：同一个标记不许两种名字并存，否则下次替换会漏一个。
  // 底表里当前是 off 的关键字也要以 false 留名（实测服务器不会同返回两种名字，
  // 真同时出现且矛盾时以 true 为准——多显示一个已读比少显示一个安全）。
  const normalized = applyKeywords({ $seen: true, $flagged: false, Important: false, $custom: true }, { [KW_FLAGGED]: true })
  assert.deepEqual(normalized, { [KW_SEEN]: true, [KW_FLAGGED]: true, $custom: true, Important: false })
  assert.ok(!('$seen' in normalized) && !('$flagged' in normalized), '输出里不许再出现 $xxx 形式的系统关键字')

  // patch 里用服务器名也认（调用方可能把读到的键名直接传回来）
  assert.deepEqual(applyKeywords({ $flagged: true }, { $seen: false }), { [KW_FLAGGED]: true, [KW_SEEN]: false })

  // 未知关键字原样保留，大小写不动：$JmapDraft 不是系统关键字，归一会把它弄丢
  assert.deepEqual(applyKeywords({ $JmapDraft: true, Important: true }, { [KW_SEEN]: true }), { $JmapDraft: true, Important: true, [KW_SEEN]: true })

  // 空底子 + 空 patch ⇒ 空表，而不是 undefined
  assert.deepEqual(applyKeywords(undefined, {}), {})
})

/* ------------------------------ 投递回执 deliverySummary ------------------------------ */

test('投递回执按实测形状分档：delivered=no 就带上服务器原文', () => {
  // 实测：EmailSubmission/get.deliveryStatus 按收件人键
  const status = {
    'someone@probe.test': { delivered: 'no', smtpReply: '550 5.1.2 Mailbox does not exist.', displayed: 'unknown' },
    'wangfang@probe.test': { delivered: 'yes', displayed: 'unknown' },
  }
  const out = deliverySummary(status)
  assert.equal(out.delivered, 1)
  assert.equal(out.rejected.length, 1)
  assert.equal(out.rejected[0].to, 'someone@probe.test')
  assert.equal(out.rejected[0].reply, '550 5.1.2 Mailbox does not exist.', '拒绝原文是这句，界面要说它，不然用户只知道“没人回”')
  assert.equal(out.unknown, 0)
})

test('不知道的不许猜：delivered 不是 yes/no 时算 unknown，既不算成功也不算退回', () => {
  const out = deliverySummary({
    'a@x.test': { delivered: 'pending' },
    'b@x.test': {},
    'c@x.test': { delivered: '' },
    'd@x.test': { delivered: 'YES' },
    'e@x.test': { delivered: ' No ' },
  })
  assert.equal(out.unknown, 3, `pending/缺键/空串都该是“不知道”：${JSON.stringify(out)}`)
  assert.equal(out.delivered, 1, 'yes 大小写与空格容错')
  assert.equal(out.rejected.length, 1, 'no 也一样容错')
  assert.equal(out.rejected[0].reply, '', '没有 smtpReply 时给空串，由调用点决定怎么说')
})

test('状态读不到时全零：什么都别说比编一个结论好', () => {
  for (const v of [null, undefined, {}, '不是对象', 42]) {
    assert.deepEqual(deliverySummary(v as never), { rejected: [], delivered: 0, unknown: 0 }, `输入 ${JSON.stringify(v)}`)
  }
})

/* ------------------------------ 列表摘要 snippetFrom ------------------------------ */

/** 只有正文部件的回包形状（给值的服务器与 mock 走这条路；Stalwart 实测 bodyValues 恒空） */
const textEmail = (value: string) => ({ textBody: [{ partId: 't' }], bodyValues: { t: { partId: 't', value } } }) as never
const htmlEmail = (value: string) => ({ htmlBody: [{ partId: 'h' }], bodyValues: { h: { partId: 'h', value } } }) as never

test('摘要首选 preview（实测正常模式的 Stalwart 就在默认属性集里回它）', () => {
  // 真机形状：只有 preview，没有 bodyValues
  assert.equal(snippetFrom({ preview: '服务器给的前缀' } as never, 80), '服务器给的前缀')

  // preview 与部件同时存在时用 preview：它是服务器已经截好的前缀，不必再解部件
  const both = {
    preview: '来自 preview',
    textBody: [{ partId: 't' }],
    bodyValues: { t: { partId: 't', value: '来自部件' } },
  } as never
  assert.equal(snippetFrom(both, 80), '来自 preview')

  // preview 按原样用：剥标签会把正文里合法的 `<` 吃掉
  assert.equal(snippetFrom({ preview: '排期 a < b 且 c > d' } as never, 80), '排期 a < b 且 c > d')

  // 空白照样折叠、超长照样截
  assert.equal(snippetFrom({ preview: '第一行\n  第二行' } as never, 80), '第一行 第二行')
  assert.equal(snippetFrom({ preview: 'abcdefghij' } as never, 4), 'abcd')

  // preview 是空白 ⇒ 仍然要能退回部件，而不是直接判「没有摘要」
  const blankPreview = {
    preview: '   ',
    textBody: [{ partId: 't' }],
    bodyValues: { t: { partId: 't', value: '部件兜底' } },
  } as never
  assert.equal(snippetFrom(blankPreview, 80), '部件兜底')
})

test('摘要优先取 textBody 对应部件的值，多行纯文本压成一行', () => {
  const both = {
    textBody: [{ partId: 't' }],
    htmlBody: [{ partId: 'h' }],
    bodyValues: { t: { partId: 't', value: '附件是 Q1 的排期表' }, h: { partId: 'h', value: '<p>HTML 版本</p>' } },
  } as never
  assert.equal(snippetFrom(both, 80), '附件是 Q1 的排期表')

  // 折叠空白：正文里的换行不能把一个表格行撑成三行
  assert.equal(snippetFrom(textEmail('张伟你好，\n\n  附件是排期表。\n—— 晓玲'), 80), '张伟你好， 附件是排期表。 —— 晓玲')

  // 第一个部件的值被 maxBodyValueBytes 截到 0 字节 ⇒ 往后找一个有内容的部件，而不是直接放弃
  const twoParts = { textBody: [{ partId: 'a' }, { partId: 'b' }], bodyValues: { a: { partId: 'a', value: '' }, b: { partId: 'b', value: '第二条部件' } } } as never
  assert.equal(snippetFrom(twoParts, 80), '第二条部件')

  // text 只有空白时也不许挡住 html 兜底
  const blankText = {
    textBody: [{ partId: 't' }],
    htmlBody: [{ partId: 'h' }],
    bodyValues: { t: { partId: 't', value: '  \n ' }, h: { partId: 'h', value: '<b>只有 html 有内容</b>' } },
  } as never
  assert.equal(snippetFrom(blankText, 80), '只有 html 有内容')
})

test('只有 html 的邮件：去标签后是当前缀，交出去的必须是纯文本', () => {
  assert.equal(
    snippetFrom(htmlEmail('<h2>Monthly report</h2><p>Your <span style="color:red">server</span> ran</p>'), 80),
    'Monthly report Your server ran',
  )
  // 标签要换成空格而不是删掉，否则两段粘成一个词（「甲乙」读起来像人名）
  assert.equal(snippetFrom(htmlEmail('<p>甲</p><p>乙</p>'), 80), '甲 乙')

  // script/style 整块删：只剥标签会把里面的代码变成「看起来像正文」的文字
  const dirty = snippetFrom(htmlEmail('<style>a{color:red}</style><script>fetch("https://evil.example/x")</script><p>正文</p>'), 80)
  assert.equal(dirty, '正文')

  // 实体必须在剥标签**之后**解：`&lt;p&gt;` 是正文里的文字，不是结构
  assert.equal(snippetFrom(htmlEmail('A &amp; B &#26376; &lt;p&gt;不是标签&lt;/p&gt;'), 80), 'A & B 月 <p>不是标签</p>')

  // 闸：结果里不许残留容器标签——界面是按纯文本渲染的，漏出标签就是漏出 HTML
  const out = snippetFrom(htmlEmail('<div><p>纯文本</p><br/><span>而已</span></div>'), 80)
  assert.equal(out, '纯文本 而已')
  assert.ok(!/<\/?(div|p|span|script|style)\b/i.test(out), `摘要里残留 HTML 标签：${out}`)
})

test('拿不到值就是空串：摘要绝不从别的字段编内容', () => {
  // 真机常见形状：请求了部件但 fetchBodyValues=false ⇒ 部件在、值不在（expandThread 走的就是这条）
  assert.equal(snippetFrom({ textBody: [{ partId: 't' }], htmlBody: [{ partId: 'h' }], bodyValues: {} } as never, 80), '')
  assert.equal(snippetFrom({ textBody: [{ partId: 't' }], bodyValues: undefined } as never, 80), '')
  assert.equal(snippetFrom({ textBody: [{ partId: 't' }] } as never, 80), '')

  // 空串 / 只有空白（值被截到 0 字节就是这一种）
  assert.equal(snippetFrom(textEmail(''), 80), '')
  assert.equal(snippetFrom(textEmail('   \n\t '), 80), '')
  // partId 在 bodyValues 里查无此键（服务器换了部件编号 / 只回了外层）
  assert.equal(snippetFrom({ textBody: [{ partId: 'ghost' }], bodyValues: { real: { partId: 'real', value: '不该出现' } } } as never, 80), '')
  // partId 是服务器给的不透明字符串：撞上继承键不许把原型上的东西读成正文
  assert.equal(snippetFrom({ textBody: [{ partId: 'constructor' }], bodyValues: {} } as never, 80), '')
  // 这条才真正盯住「按键判定」：原型上恰好有同名键且带 value 时，直接 `values[partId]` 会读出内容
  const inherited = Object.create({ constructor: { partId: 'constructor', value: '不该出现' } })
  assert.equal(snippetFrom({ textBody: [{ partId: 'constructor' }], bodyValues: inherited } as never, 80), '')
  // 外层 multipart 的 partId 是 null；`bodyValues['']` 那种脏键也不算值
  assert.equal(snippetFrom({ textBody: [{ partId: null }], bodyValues: { '': { partId: '', value: '不该出现' } } } as never, 80), '')
  // 值不是字符串（别的实现回成对象 / 缺 value）
  assert.equal(snippetFrom({ textBody: [{ partId: 't' }], bodyValues: { t: { partId: 't', value: undefined } } } as never, 80), '')
  assert.equal(snippetFrom({ textBody: [{ partId: 't' }], bodyValues: { t: { partId: 't' } } } as never, 80), '')
  // 整封没有正文、根本没有这封邮件
  assert.equal(snippetFrom({ id: 'e1', subject: '只有主题' } as never, 80), '')
  assert.equal(snippetFrom(undefined, 80), '')
  assert.equal(snippetFrom(null, 80), '')
  // 靶子：以前界面写的是 `preview || addressesText(to)`，没摘要时把收件人印在摘要列里。
  // 关键字（含服务器存的 `$seen` 与规范的 `\Seen` 两种名字）更不是正文来源。
  assert.equal(snippetFrom({ keywords: { $seen: true }, to: [{ email: 'a@x.test' }] } as never, 80), '')
  assert.equal(snippetFrom({ keywords: { '\\Seen': false }, from: [{ email: 'b@x.test' }] } as never, 80), '')
})

test('maxChars 按字符（码点）截断，上限只管截不管顺序', () => {
  const cn = textEmail('一二三四五六七八九十')
  assert.equal(snippetFrom(cn, 5), '一二三四五')
  assert.equal(snippetFrom(cn, 20), '一二三四五六七八九十')
  // 口径是码点：slice(0, 2) 按 UTF-16 切只会给出一个 emoji
  assert.equal(snippetFrom(textEmail('😀😀😀'), 2), '😀😀')
  // 截断发生在折叠空白之后：前导空白不许吃掉预算
  assert.equal(snippetFrom(textEmail('  甲\n\n乙   丙  丁  '), 5), '甲 乙 丙')
  // 0 / 负数 / NaN ⇒ 空串；Infinity ⇒ 不限量
  assert.equal(snippetFrom(cn, 0), '')
  assert.equal(snippetFrom(cn, -5), '')
  assert.equal(snippetFrom(cn, Number.NaN), '')
  assert.equal(snippetFrom(cn, Number.POSITIVE_INFINITY), '一二三四五六七八九十')
  // html 兜底同样受 maxChars 约束（正文部件可能整封都没被服务器截断）
  assert.equal(snippetFrom(htmlEmail('<p>一二三四五六七八九十</p>'), 4), '一二三四')
})

/* ------------------------------------------------------------------ */
/* destroy 的判定：方法 ok 不等于对象删掉了                              */
/* ------------------------------------------------------------------ */

test('destroyOutcome：全部真的出现在 destroyed 里才算删掉', () => {
  const out = destroyOutcome({ destroyed: ['a', 'b'] }, ['a', 'b'])
  assert.deepEqual(out.destroyed, ['a', 'b'])
  assert.deepEqual(out.failed, [])
})

test('destroyOutcome：notDestroyed 里的带原因，其余照常算成功', () => {
  const out = destroyOutcome(
    { destroyed: ['a'], notDestroyed: { b: { type: 'mailboxHasEmail', description: 'Mailbox is not empty.' } } },
    ['a', 'b'],
  )
  assert.deepEqual(out.destroyed, ['a'])
  assert.deepEqual(out.failed, [{ id: 'b', reason: 'mailboxHasEmail' }])
})

test('destroyOutcome：上游静默忽略（ok 但 destroyed 空）必须算失败，不能报"已删除"', () => {
  // 这正是 updateEmails 那类"回 ok 却一封没动"的形态；只看 await 没抛错就会谎报成功
  const out = destroyOutcome({}, ['a'])
  assert.deepEqual(out.destroyed, [])
  assert.deepEqual(out.failed, [{ id: 'a', reason: 'jmap/missing-destroyed-entry' }])
})

test('destroyOutcome：destroyed 里混进来的别的 id 不计入本次结果', () => {
  const out = destroyOutcome({ destroyed: ['someone-else'] }, ['a'])
  assert.deepEqual(out.destroyed, [])
  assert.deepEqual(out.failed, [{ id: 'a', reason: 'jmap/missing-destroyed-entry' }])
})

test('destroyOutcome：同一 id 既在 destroyed 又在 notDestroyed —— 按失败算（保守）', () => {
  const out = destroyOutcome({ destroyed: ['a'], notDestroyed: { a: 'forbidden' } }, ['a'])
  assert.deepEqual(out.destroyed, [])
  assert.deepEqual(out.failed, [{ id: 'a', reason: 'forbidden' }])
})

/* ------------------------------------------------------------------ */
/* update 的逐 id 证据：批量写不许把部分成功报成全成功                    */
/* ------------------------------------------------------------------ */

test('failedUpdateIds：全都出现在 updated 里（值 null）才算都成功', () => {
  assert.deepEqual(failedUpdateIds({ updated: { a: null, b: null } }, ['a', 'b']), [])
})

test('failedUpdateIds：被上游静默丢掉的那些必须算失败（不能只看首封）', () => {
  // 这是旧写法的漏洞：拿 requested[0] 试一下就算整批通过
  assert.deepEqual(failedUpdateIds({ updated: { a: null } }, ['a', 'b']), ['b'])
  assert.deepEqual(failedUpdateIds({ updated: {} }, ['a', 'b']), ['a', 'b'])
})

test('failedUpdateIds：notUpdated 里的按失败算，无关的 notUpdated 键不会误伤', () => {
  assert.deepEqual(failedUpdateIds({ updated: { a: null }, notUpdated: { b: { type: 'invalidProperties' } } }, ['a', 'b']), ['b'])
  assert.deepEqual(failedUpdateIds({ updated: { a: null, b: null }, notUpdated: { other: 'x' } }, ['a', 'b']), [])
})

test('failedUpdateIds：空请求不做任何推断', () => {
  assert.deepEqual(failedUpdateIds({}, []), [])
})

test('多账号选择：上次选中的账号有效就用它，失效/未开通则回落到第一个可用账号', () => {
  const list = [
    { id: '1', email: 'a@x', stalwartAccountId: 'a', provisioned: true },
    { id: '2', email: 'b@x', stalwartAccountId: 'b', provisioned: true },
    { id: '3', email: 'c@x', stalwartAccountId: 'c', provisioned: false },
  ] as Parameters<typeof chooseMailAccount>[0]
  assert.equal(chooseMailAccount(list, 'b')?.stalwartAccountId, 'b')
  assert.equal(chooseMailAccount(list, 'c')?.stalwartAccountId, 'a')
  assert.equal(chooseMailAccount(list, 'gone')?.stalwartAccountId, 'a')
  assert.equal(chooseMailAccount(list, null)?.stalwartAccountId, 'a')
  assert.equal(chooseMailAccount(undefined, 'b'), undefined)
})

test('unreadDeltaByMailbox：未读→已读每个所在邮箱各 -1；已读再标已读不计数', () => {
  type Row = { id: string; mailboxIds?: Record<string, boolean>; keywords?: Record<string, boolean> }
  const emails: Row[] = [
    { id: 'e1', mailboxIds: { a: true }, keywords: {} },
    { id: 'e2', mailboxIds: { a: true, b: true }, keywords: { $seen: true } },
    { id: 'e3', mailboxIds: { a: true }, keywords: { '\Seen': true } },
  ]
  assert.deepEqual(unreadDeltaByMailbox(emails, ['e1'], true), { a: -1 })
  assert.deepEqual(unreadDeltaByMailbox(emails, ['e2', 'e3'], true), {}, '本来就是已读的不能把数字扣下去')
  assert.deepEqual(unreadDeltaByMailbox(emails, ['e1', 'e2'], false), { a: 1, b: 1 }, 'e1 本来就是未读，标回未读是 no-op；e2 已读→未读按所在每个邮箱各 +1')
})

test('unreadDeltaByMailbox：找不到的 id 直接跳过，不瞎猜', () => {
  assert.deepEqual(unreadDeltaByMailbox([], ['ghost'], true), {})
})
