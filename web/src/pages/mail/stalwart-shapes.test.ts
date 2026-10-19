/**
 * 用**客户端真发出去的载荷**打一台正常模式的 Stalwart。运行：
 *
 *   cd web
 *   NEXEMAIL_STALWART_URL=http://127.0.0.1:8080 \
 *   NEXEMAIL_STALWART_ACCOUNT=<accountId> \
 *   NEXEMAIL_STALWART_ADDR=<邮箱地址> NEXEMAIL_STALWART_PW=<口令> \
 *   NEXEMAIL_STALWART_SENT=<已发送邮箱 id> NEXEMAIL_STALWART_DRAFTS=<草稿箱 id> \
 *   node --test src/pages/mail/stalwart-shapes.test.ts
 *
 * 与 `internal/mail/jmap/spike_test.go` 的分工：那边断言的是**服务器形状**（载荷是测试自己搭的）；
 * 这里断的是「`draft.ts` 发出去的那份东西在真机上成立不成立」。
 * 这个区分不是形式主义：2026-10-19 就是这条测法查出三个 spike 全绿的缺陷
 * （`parts:` 被静默忽略 ⇒ 草稿一直没有正文；`Email/set.update` 改不动内容 ⇒ 每次自动保存被整条拒绝；
 * 提交带 `onSuccess*` ⇒ 发送每次都失败）。测试手搭的载荷照不出客户端自己的写法。
 *
 * 没配环境变量就整条 skip——skip 不等于通过，这是有意的。
 * 口令只从环境变量读，绝不打印（失败信息里只放响应正文）。
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { buildDraftCreate, draftRebuildSet, REBUILD_ALIAS, type DraftPayload } from './draft.ts'

const BASE = (process.env.NEXEMAIL_STALWART_URL ?? '').replace(/\/+$/, '')
const ACCOUNT = process.env.NEXEMAIL_STALWART_ACCOUNT ?? ''
const ADDR = process.env.NEXEMAIL_STALWART_ADDR ?? ''
const PW = process.env.NEXEMAIL_STALWART_PW ?? ''
const DRAFTS = process.env.NEXEMAIL_STALWART_DRAFTS ?? ''
const SENT = process.env.NEXEMAIL_STALWART_SENT ?? ''

// 草稿箱 id 也必需：新建的邮件必须至少在一个邮箱里，否则 Email/set 直接被拒
const READY = !!(BASE && ACCOUNT && ADDR && PW && DRAFTS)
const SKIP = READY ? false : '未配置 NEXEMAIL_STALWART_*（含 DRAFTS）环境变量：这条只在正常模式的真实例上跑得动（skip ≠ 通过）'

/**
 * JMAP 响应体是自由 JSON，这里不打算为探针再写一遍类型；
 * 集中成一个别名，是为了让「没有类型的地方」在一处看得见，而不是散在各行的 any。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Jmap = Record<string, any>

const MAIL = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']
const SUB = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission']
const AUTH = 'Basic ' + Buffer.from(`${ADDR}:${PW}`).toString('base64')
/** 本域里一定不存在的收件人：只产生退信，不会真发到谁的邮箱 */
const RCPT = `a11-nonexistent-user@${ADDR.split('@')[1] ?? 'localhost'}`

let seq = 0
const created: string[] = []
const submissions: string[] = []

async function jmap(methodCalls: unknown[][], using = MAIL): Promise<Jmap> {
  const res = await fetch(`${BASE}/jmap/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ using, methodCalls }),
  })
  const j = (await res.json()) as { methodResponses?: Jmap[][] }
  const first = j.methodResponses?.[0]?.[1]
  assert.ok(first, `响应里没有 methodResponses（HTTP ${res.status}）：${JSON.stringify(j).slice(0, 200)}`)
  return first as Jmap
}

async function bodyText(blobId: string, type: string): Promise<string> {
  const r = await fetch(`${BASE}/jmap/download/${ACCOUNT}/${blobId}/body?accept=${encodeURIComponent(type)}`, {
    headers: { Authorization: AUTH },
  })
  assert.equal(r.status, 200, `下载部件 ${blobId} 返回 ${r.status}`)
  return r.text()
}

function payload(subject: string, over: Partial<DraftPayload> = {}): DraftPayload {
  const textValue = `${subject} 的纯文本正文`
  return {
    subject,
    from: [{ email: ADDR, name: 'spike' }],
    to: [{ email: RCPT }],
    htmlBodyPartId: 'alt-html',
    textBodyPartId: 'alt-text',
    bodyValues: {
      'alt-text': { partId: 'alt-text', value: textValue },
      'alt-html': { partId: 'alt-html', value: `<p>${textValue}</p>` },
    },
    mailboxIds: DRAFTS ? { [DRAFTS]: true } : {},
    ...over,
  }
}

async function createDraft(subject: string, over: Partial<DraftPayload> = {}): Promise<string> {
  const alias = `c${(seq += 1)}`
  const m = await jmap([['Email/set', { accountId: ACCOUNT, create: { [alias]: buildDraftCreate(payload(subject, over)) } }, '#0']])
  assert.ok(!m.notCreated?.[alias], `客户端的 create 载荷被拒：${JSON.stringify(m.notCreated?.[alias])}`)
  const id = m.created[alias].id
  created.push(id)
  return id
}

async function readEmail(id: string, properties: string[]): Promise<Jmap> {
  const m = await jmap([['Email/get', { accountId: ACCOUNT, ids: [id], properties }, '#0']])
  return m.list?.[0] ?? null
}

test('客户端的草稿载荷在真机上落到正文（subParts 那条路）', { skip: SKIP }, async () => {
  const subject = `qoder-shape-${Date.now().toString(36)}`
  const id = await createDraft(subject)
  const e = await readEmail(id, ['size', 'subject', 'textBody', 'htmlBody', 'bodyValues', 'preview'])

  // 写错过一次（发 parts:）的表征就是：建得出来、size 只有 300 多字节、部件表空
  assert.ok((e.size ?? 0) > 500, `size=${e.size} 落在「空 multipart」的实测区间里，正文没进去`)
  assert.ok(e.textBody?.[0]?.blobId, `textBody 没有带 blobId 的部件：${JSON.stringify(e.textBody)}`)
  assert.ok(e.htmlBody?.[0]?.blobId, `htmlBody 没有带 blobId 的部件：${JSON.stringify(e.htmlBody)}`)

  // 读侧实测只能按部件 blobId 下载（bodyValues 在这台服务器上恒空）
  assert.deepEqual(e.bodyValues ?? {}, {}, 'bodyValues 竟然有值——服务器行为变了，bodies.ts 的取法要重看')
  const text = await bodyText(e.textBody[0].blobId, e.textBody[0].type ?? 'text/plain')
  assert.ok(text.includes(subject), `纯文本部件里没有写进去的正文：${JSON.stringify(text.slice(0, 120))}`)

  // 列表摘要走 preview
  assert.equal(typeof e.preview, 'string', '默认取法里没有 preview（列表摘要就没数据源了）')
  assert.ok(e.preview.includes(subject), `preview 里没有正文前缀：${JSON.stringify(e.preview)}`)
})

test('带附件的草稿：正文与附件都在，附件带 Content-Disposition', { skip: SKIP }, async () => {
  const bytes = 'QODER-ATTACH-PAYLOAD'
  const up = await (await fetch(`${BASE}/jmap/upload/${ACCOUNT}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: AUTH },
    body: bytes,
  })).json()
  assert.ok(up.blobId, `上传没拿到 blobId：${JSON.stringify(up).slice(0, 200)}`)

  const subject = `qoder-attach-${Date.now().toString(36)}`
  const id = await createDraft(subject, { attachments: [{ blobId: up.blobId, size: up.size, type: 'application/octet-stream', name: 'qoder.bin' }] })
  const e = await readEmail(id, ['size', 'blobId', 'attachments', 'textBody'])
  assert.ok((e.size ?? 0) > 500, `带附件的草稿 size=${e.size}，正文大概没进去`)
  const att = (e.attachments ?? []).find((p: Jmap) => p.name === 'qoder.bin')
  assert.ok(att, `读回的 attachments 里没有 qoder.bin：${JSON.stringify(e.attachments)}`)
  const got = await bodyText(att.blobId, 'application/octet-stream')
  assert.ok(got.includes(bytes), '附件字节取不回来')

  const raw = await bodyText(e.blobId, 'application/octet-stream')
  // 只给 name 不给 disposition 时真机不出 Content-Disposition（这就是 draft.ts 里写死它的原因）
  assert.match(raw, /Content-Disposition:\s*attachment/i, '导出的 MIME 里没有 Content-Disposition: attachment')
  const text = await bodyText(e.textBody[0].blobId, 'text/plain')
  assert.ok(text.includes(subject), `附件把正文挤掉了：${JSON.stringify(text.slice(0, 120))}`)
})

test('编辑草稿走重建：create+destroy 同批，旧的那封消失', { skip: SKIP }, async () => {
  const subject = `qoder-rebuild-${Date.now().toString(36)}`
  const oldId = await createDraft(subject)
  const before = await readEmail(oldId, ['keywords', 'size'])

  const set = draftRebuildSet(oldId, payload(`${subject}-改过`, { keywords: before.keywords }))
  assert.ok(!('update' in set), '重建载荷里出现了 update：实测内容属性改不动，整条会被拒')
  const m = await jmap([['Email/set', { accountId: ACCOUNT, ...set }, '#0']])
  assert.ok(!m.notCreated?.[REBUILD_ALIAS], `重建的 create 被拒：${JSON.stringify(m.notCreated?.[REBUILD_ALIAS])}`)
  const newId = m.created?.[REBUILD_ALIAS]?.id
  assert.ok(newId, `created 里抠不出新 id：${JSON.stringify(m).slice(0, 240)}`)
  created.push(newId)
  assert.ok(Array.isArray(m.destroyed) && m.destroyed.includes(oldId), `旧草稿没在同一批里销毁：${JSON.stringify(m.destroyed)}`)

  assert.equal(await readEmail(oldId, ['subject']), null, 'destroyed 报了成功但旧草稿还读得回来')
  const after = await readEmail(newId, ['subject', 'keywords', 'size', 'mailboxIds'])
  assert.equal(after.subject, `${subject}-改过`, '主题没换成新的（重建等于白做）')
  assert.ok((after.size ?? 0) > 500, `重建后 size=${after.size}，正文丢了`)
  assert.deepEqual(
    Object.keys(after.keywords ?? {}).sort(),
    Object.keys(before.keywords ?? {}).sort(),
    `重建把关键字弄丢了：${JSON.stringify(before.keywords)} → ${JSON.stringify(after.keywords)}`,
  )
})

test('发送序列：提交不带级联字段，成功后自己把草稿搬进已发送', { skip: SKIP }, async (t) => {
  if (!SENT) { t.skip('没配 NEXEMAIL_STALWART_SENT：搬草稿这一步验不了'); return }
  const subject = `qoder-send-${Date.now().toString(36)}`
  const id = await createDraft(subject)

  const ids = await jmap([['Identity/get', { accountId: ACCOUNT, ids: null, properties: ['id', 'email'] }, '#0']], SUB)
  const identity = ids.list?.[0]
  assert.ok(identity?.id, `这台实例没有可用身份：${JSON.stringify(ids).slice(0, 200)}`)

  const sub = await jmap([['EmailSubmission/set', { accountId: ACCOUNT, create: { s1: { identityId: identity.id, emailId: id } } }, '#0']], SUB)
  assert.ok(!sub.notCreated?.s1, `提交被拒（客户端已经不发级联字段了，这里再出现就是上游改了）：${JSON.stringify(sub.notCreated?.s1)}`)
  const submissionId = sub.created?.s1?.id
  assert.ok(submissionId, `created 里没有提交 id：${JSON.stringify(sub).slice(0, 200)}`)
  submissions.push(submissionId)

  const still = await readEmail(id, ['mailboxIds'])
  assert.ok(still?.mailboxIds?.[DRAFTS], '提交后草稿自己离开了 Drafts——与实测不符，重看这段的写法')
  const move = await jmap([['Email/set', { accountId: ACCOUNT, update: { [id]: { mailboxIds: { [SENT]: true } } } }, '#0']])
  assert.ok(move.updated && id in move.updated, `搬草稿被拒：${JSON.stringify(move.notUpdated)}`)
  const moved = await readEmail(id, ['mailboxIds'])
  assert.ok(moved.mailboxIds?.[SENT] && !moved.mailboxIds?.[DRAFTS], `没真的搬走：${JSON.stringify(moved.mailboxIds)}`)

  // 投递状态要说得出：读不到就说明「发出去却没送到」这件事又变成看不见的了
  const st = await jmap([['EmailSubmission/get', { accountId: ACCOUNT, ids: [submissionId], properties: ['id', 'deliveryStatus'] }, '#0']], SUB)
  const entry = st.list?.[0]
  assert.ok(entry, `EmailSubmission/get 读不回提交：${JSON.stringify(st).slice(0, 200)}`)
  assert.ok(entry.deliveryStatus && RCPT in entry.deliveryStatus, `deliveryStatus 里没有这个收件人：${JSON.stringify(entry).slice(0, 240)}`)
  const d = entry.deliveryStatus[RCPT]
  assert.ok('delivered' in d, `投递项里没有 delivered：${JSON.stringify(d)}`)
  if (String(d.delivered).toLowerCase() === 'no') {
    assert.ok(typeof d.smtpReply === 'string' && d.smtpReply.length > 0, `退回却没给 smtpReply：${JSON.stringify(d)}`)
  }
})

// 建出来的样本都清掉；已提交成功的那封只能删提交记录，退信本身留在队列/日志里，回收不了。
after(async () => {
  if (!READY) return
  if (submissions.length) {
    await jmap([['EmailSubmission/set', { accountId: ACCOUNT, destroy: submissions }, '#0']], SUB).catch(() => undefined)
  }
  if (created.length) {
    await jmap([['Email/set', { accountId: ACCOUNT, destroy: created }, '#0']]).catch(() => undefined)
  }
})
