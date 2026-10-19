/**
 * draft.ts 的自检。运行：cd web && node --test src/pages/mail/
 *
 * 存在的首要理由只有一个：「Email/set.update 到底发不发 keywords」这条会**静默洗掉用户数据**，
 * 而它原先住在 jmap.ts 里——那个文件带着 `@/framework/request/http` 的依赖链，node 跑不动，
 * 于是修完就只能靠人肉读代码背书（上一轮就是这么交出来的）。抽成纯模块后这条有了闸。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildDraftCreate, draftUpdatePatch, type DraftPayload } from './draft.ts'

function payload(over: Partial<DraftPayload> = {}): DraftPayload {
  return {
    subject: '排期确认',
    from: [{ email: 'me@x.test', name: '我' }],
    to: [{ email: 'you@x.test' }],
    htmlBodyPartId: 'alt-html',
    textBodyPartId: 'alt-text',
    bodyValues: {
      'alt-text': { partId: 'alt-text', value: '纯文本正文' },
      'alt-html': { partId: 'alt-html', value: '<p>html 正文</p>' },
    },
    mailboxIds: { drafts: true },
    ...over,
  }
}

test('create 带 keywords，update 一定不带（带了就会把草稿其余关键字整体替换掉）', () => {
  const create = buildDraftCreate(payload({ keywords: { '\\Answered': true } }))
  assert.deepEqual(create.keywords, { '\\Answered': true })

  const update = draftUpdatePatch(payload({ keywords: { '\\Answered': true } }))
  assert.ok(!('keywords' in update), `update 里出现了 keywords，实测那是整体替换，会把标星/已回复抹掉：${JSON.stringify(update)}`)

  // 底表（create 缺省那张）也必须被 update 排除掉，不能"只是没传"
  const bareUpdate = draftUpdatePatch(payload())
  assert.ok(!('keywords' in bareUpdate))

  // 靶子：如果实现退化成 draftUpdatePatch === buildDraftCreate，上面三条会同时红。
  assert.notEqual(update, create)
})

test('update 除了 keywords 之外与 create 同形（省略一个属性不等于少发一整个草稿）', () => {
  const p = payload({ cc: [{ email: 'cc@x.test' }], inReplyTo: ['<m1@x.test>'], references: ['<m1@x.test>'] })
  const create = buildDraftCreate(p)
  const update = draftUpdatePatch(p)
  assert.deepEqual(Object.keys(update).sort(), Object.keys(create).filter((k) => k !== 'keywords').sort())
  assert.deepEqual(update.mailboxIds, { drafts: true })
  assert.equal(update.subject, '排期确认')
  assert.deepEqual(update.to, [{ email: 'you@x.test' }])
  assert.deepEqual(update.inReplyTo, ['<m1@x.test>'])
  assert.ok(update.bodyStructure && update.bodyValues, '正文结构/取值必须照发，否则服务器拼不出 MIME')
})

test('缺省关键字表不能被共享出去（谁改返回值就会污染后面每一封草稿）', () => {
  const kw = (buildDraftCreate(payload()).keywords ?? {}) as Record<string, boolean>
  const kw2 = (buildDraftCreate(payload()).keywords ?? {}) as Record<string, boolean>
  // 断言一律对展开副本做：node 的 deepEqual 带断言签名，直接 deepEqual(kw, …) 会把 kw
  // 收窄成 {'\Seen': boolean}，下一行再写 kw['\Flagged'] 就编译不过了。
  assert.notEqual(kw, kw2, '两次 create 拿到的是同一个对象引用，改一个会坏全部')
  kw['\\Flagged'] = true
  assert.deepEqual({ ...kw2 }, { '\\Seen': false }, '前一次返回值被改，影响了后一次')
  assert.deepEqual({ ...kw }, { '\\Seen': false, '\\Flagged': true })
})

test('正文部件写在 subParts 里：写成 parts 会被服务器静默丢弃（实测正文全丢且零报错）', () => {
  const bs = buildDraftCreate(payload()).bodyStructure as {
    type: string
    parts?: unknown
    subParts: Array<Record<string, unknown>>
  }
  assert.equal(bs.type, 'multipart/alternative')
  assert.ok(!('parts' in bs), '载荷里不能再出现 parts：那是被静默忽略的字段名')
  const ids = bs.subParts.map((x) => x.partId)
  assert.deepEqual(ids, ['alt-text', 'alt-html'])
  assert.deepEqual(bs.subParts.map((x) => x.type), ['text/plain', 'text/html'])
  // 部件不许写 blobId: <partId>：blobId 指的是 Blob/upload 回来的真 blob，
  // 引用不存在的 blob 时 create 直接被拒（invalidProperties: bodyStructure/blobId）。
  for (const part of bs.subParts) {
    assert.ok(!('blobId' in part), `部件把 partId 当 blob 引用了：${JSON.stringify(part)}`)
  }
})

test('带附件时外层换 multipart/mixed，附件与正文分开成组，且附件带 disposition', () => {
  const p = payload({ attachments: [{ blobId: 'blob1', size: 2048, type: 'application/pdf', name: '排期.pdf' }] })
  const bs = buildDraftCreate(p).bodyStructure as { type: string; subParts: Array<Record<string, unknown>> }
  assert.equal(bs.type, 'multipart/mixed')
  assert.equal(bs.subParts.length, 2)
  const inner = bs.subParts[0] as { type: string; parts?: unknown; subParts: Array<Record<string, unknown>> }
  assert.equal(inner.type, 'multipart/alternative')
  assert.ok(!('parts' in inner), '嵌套层同样必须是 subParts')
  assert.equal(inner.subParts.length, 2)
  const att = bs.subParts[1] as Record<string, unknown>
  assert.equal(att.blobId, 'blob1')
  assert.equal(att.name, '排期.pdf')
  // 不写 disposition 时服务器只出 Content-Type; name="…"，没有 Content-Disposition，
  // 收件端就不把它当附件（实测）。
  assert.equal(att.disposition, 'attachment')
})

test('没有的收件人/引用字段不出现在载荷里（发 null 与不发不是一回事）', () => {
  const one = buildDraftCreate(payload())
  for (const k of ['cc', 'bcc', 'inReplyTo', 'references']) {
    assert.ok(!(k in one), `空值不该出现在载荷里：${k}`)
  }
})
