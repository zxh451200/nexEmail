/**
 * draft.ts 的自检。运行：cd web && node --test src/pages/mail/
 *
 * 存在的首要理由：这台服务器**改不动草稿内容**（实测 `Email/set.update` 只接受 keywords 与
 * mailboxIds），所以「保存草稿」必须是 create+destroy 重建；这个形状一旦退回 `update:`，
 * 每次自动保存都会被整条拒绝，而 jmap.ts 带着框架依赖链 node 跑不动，只能靠这个纯模块把关。
 * 正文部件的字段名（subParts 而不是 parts）同样在这里钉住——写错的那几天是静默丢正文。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildDraftCreate, draftRebuildSet, REBUILD_ALIAS, type DraftPayload } from './draft.ts'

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

test('改草稿是重建：一批里 create 新的 + destroy 旧的，绝不发 update', () => {
  const set = draftRebuildSet('old-draft-id', payload({ keywords: { '\\Answered': true } }))
  assert.ok(!('update' in set), `实测内容属性一律改不动，还发 update 就是每次都失败：${JSON.stringify(Object.keys(set))}`)
  const created = (set.create as Record<string, Record<string, unknown>>)[REBUILD_ALIAS]
  assert.ok(created, `create 里必须有 ${REBUILD_ALIAS} 这个别名`)
  assert.deepEqual(set.destroy, ['old-draft-id'], '旧的那封必须在同一批里销毁')
  assert.deepEqual(created.keywords, { '\\Answered': true }, '重建必须带上关键字表，否则回复草稿的 \Answered 会丢')
})

test('重建用的 create 载荷与直接新建一模一样（重建不许悄悄少发正文或收件人）', () => {
  const p = payload({ cc: [{ email: 'cc@x.test' }], inReplyTo: ['<m1@x.test>'], references: ['<m1@x.test>'] })
  const direct = buildDraftCreate(p)
  const viaRebuild = (draftRebuildSet('old', p).create as Record<string, Record<string, unknown>>)[REBUILD_ALIAS]
  // sentAt 是每次调用现盖的时间戳，两次调用不会逐字节相同——比的是「除时间外完全同形」
  const { sentAt: t1, ...rest1 } = direct
  const { sentAt: t2, ...rest2 } = viaRebuild ?? {}
  assert.deepEqual(rest2, rest1)
  assert.equal(typeof t1, 'string')
  assert.equal(typeof t2, 'string')
  assert.ok(viaRebuild?.bodyStructure && viaRebuild?.bodyValues, '正文结构/取值必须照发，否则服务器拼不出 MIME')
  assert.deepEqual(viaRebuild.inReplyTo, ['<m1@x.test>'], '回复关系只能靠载荷带上——实测 inReplyTo 也改不动，重建时丢了就永远补不回来')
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
