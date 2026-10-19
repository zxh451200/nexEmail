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

test('正文部件：两个 partId 各自带类型，size 是 UTF-8 字节数不是字符数', () => {
  const bs = buildDraftCreate(payload()).bodyStructure as { type: string; parts: Array<Record<string, unknown>> }
  assert.equal(bs.type, 'multipart/alternative')
  const ids = bs.parts.map((x) => x.partId)
  assert.deepEqual(ids, ['alt-text', 'alt-html'])
  const types = bs.parts.map((x) => x.type)
  assert.deepEqual(types, ['text/plain', 'text/html'])
  // 「纯文本正文」=5 字符但 15 字节：按字符数算会让服务器拿到错的 length
  assert.equal(bs.parts[0].size, 15)
  assert.equal(bs.parts[1].size, new TextEncoder().encode('<p>html 正文</p>').length)
})

test('带附件时外层换 multipart/mixed，附件与正文分开成组', () => {
  const p = payload({ attachments: [{ blobId: 'blob1', size: 2048, type: 'application/pdf', name: '排期.pdf' }] })
  const bs = buildDraftCreate(p).bodyStructure as { type: string; parts: Array<Record<string, unknown>> }
  assert.equal(bs.type, 'multipart/mixed')
  assert.equal(bs.parts.length, 2)
  const inner = bs.parts[0] as { type: string; parts: Array<Record<string, unknown>> }
  assert.equal(inner.type, 'multipart/alternative')
  assert.equal(inner.parts.length, 2)
  const att = bs.parts[1] as Record<string, unknown>
  assert.equal(att.blobId, 'blob1')
  assert.equal(att.name, '排期.pdf')
})

test('没有的收件人/引用字段不出现在载荷里（发 null 与不发不是一回事）', () => {
  const one = buildDraftCreate(payload())
  for (const k of ['cc', 'bcc', 'inReplyTo', 'references']) {
    assert.ok(!(k in one), `空值不该出现在载荷里：${k}`)
  }
})
