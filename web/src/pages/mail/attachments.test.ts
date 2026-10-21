/**
 * 附件清单 / 预览判定的闸。
 * 重点盯两条旧缺陷：正文 text 叶子被当成附件、真正的 txt 附件被 `text/*` 过滤掉。
 * 运行：cd web && node --test src/pages/mail/
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attachmentPartsOf, emlFileName, previewKind, previewTextTooLarge, TEXT_PREVIEW_MAX_BYTES } from './attachments.ts'
import type { Email, EmailBodyPart } from './api.ts'

const part = (p: Partial<EmailBodyPart>): EmailBodyPart => ({ blobId: 'b', type: 'application/octet-stream', size: 0, ...p })

test('正文 text 叶子没有名字/attachment 处置，不得当附件列出来', () => {
  const email = {
    id: 'e1',
    bodyStructure: { type: 'multipart/mixed', subParts: [part({ blobId: 'b-text', type: 'text/plain' })] },
  } as Email
  assert.deepEqual(attachmentPartsOf(email), [])
})

test('有名字的 text/csv 附件必须保留（旧逻辑按 text/* 一律过滤）', () => {
  const txt = part({ blobId: 'b-txt', type: 'text/plain', name: 'notes.txt', disposition: 'attachment' })
  const email = {
    id: 'e1',
    attachments: [txt],
    bodyStructure: { type: 'multipart/mixed', subParts: [part({ blobId: 'b-body', type: 'text/plain' }), txt] },
  } as Email
  assert.deepEqual(attachmentPartsOf(email).map((p) => p.blobId), ['b-txt'])
})

test('只有 name、没有 disposition 的部件也算附件（实测读回 disposition=null）', () => {
  const bare = part({ blobId: 'b-bare', name: 'notes.bin', disposition: null })
  const email = { id: 'e1', bodyStructure: { type: 'multipart/mixed', subParts: [bare] } } as Email
  assert.deepEqual(attachmentPartsOf(email).map((p) => p.blobId), ['b-bare'])
})

test('内联图（带 cid）不算附件；同一 blob 重复出现只留一条', () => {
  const inline = part({ blobId: 'b-inline', type: 'image/png', name: 'banner.png', cid: 'cid1' })
  const file = part({ blobId: 'b-file', type: 'application/pdf', name: 'a.pdf' })
  const email = { id: 'e1', attachments: [inline, file], bodyStructure: { type: 'multipart/mixed', subParts: [file] } } as Email
  assert.deepEqual(attachmentPartsOf(email).map((p) => p.blobId), ['b-file'])
})

test('预览类型：图片/PDF/文本/其余', () => {
  assert.equal(previewKind(part({ type: 'image/png' })), 'image')
  assert.equal(previewKind(part({ type: '', name: 'photo.JPG' })), 'image')
  assert.equal(previewKind(part({ type: 'application/pdf' })), 'pdf')
  assert.equal(previewKind(part({ type: '', name: '合同.pdf' })), 'pdf')
  assert.equal(previewKind(part({ type: 'text/csv' })), 'text')
  assert.equal(previewKind(part({ type: 'application/json' })), 'text')
  assert.equal(previewKind(part({ type: 'application/zip', name: 'a.zip' })), 'none')
})

test('文本预览上限：恰好等于上限可以预览，超过一个字节就不行', () => {
  assert.equal(previewTextTooLarge(TEXT_PREVIEW_MAX_BYTES), false)
  assert.equal(previewTextTooLarge(TEXT_PREVIEW_MAX_BYTES + 1), true)
  assert.equal(previewTextTooLarge(undefined), false)
})

test('原始邮件文件名去掉路径分隔符，空主题回落 id', () => {
  assert.equal(emlFileName('a/b:c*?', 'em-1'), 'a b c.eml')
  assert.equal(emlFileName('   ', 'em-1'), 'em-1.eml')
  assert.equal(emlFileName(undefined, 'em-1'), 'em-1.eml')
})
