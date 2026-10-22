/**
 * 快速回复载荷的闸：主题只加一次 Re、线程头正确、正文转义、签名只拼一次。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildQuickReplyPayload, quickReplySubject } from './quickreply.ts'

const input = {
  text: '收到，<明天>见',
  subject: '项目排期',
  from: { name: '张伟', email: 'zhangwei@nexmail.dev' },
  to: [{ name: '王芳', email: 'wangfang@nexmail.dev' }],
  messageId: ['<m1@nexmail.dev>'],
  references: ['<m0@nexmail.dev>'],
  threadId: 'th-1',
  draftsMailboxId: 'mb-drafts',
  signature: '<p>张伟 · NexAdmin</p>',
}

test('主题只加一次 Re:', () => {
  assert.equal(quickReplySubject('项目排期'), 'Re: 项目排期')
  assert.equal(quickReplySubject('Re: 项目排期'), 'Re: 项目排期')
  assert.equal(quickReplySubject('  re : 项目排期'), 'Re: 项目排期')
  assert.equal(quickReplySubject(''), 'Re:')
})

test('收件人、线程头、草稿箱与关键字形状正确', () => {
  const p = buildQuickReplyPayload(input)
  assert.equal(p.subject, 'Re: 项目排期')
  assert.deepEqual(p.to, input.to)
  assert.deepEqual(p.inReplyTo, ['<m1@nexmail.dev>'])
  assert.deepEqual(p.references, ['<m0@nexmail.dev>', '<m1@nexmail.dev>'])
  assert.equal(p.threadId, 'th-1')
  assert.deepEqual(p.mailboxIds, { 'mb-drafts': true })
  assert.equal(p.keywords?.['\\Answered'], true)
})

test('正文按纯文本转义，签名拼在正文之后且只拼一次', () => {
  const p = buildQuickReplyPayload(input)
  const html = p.bodyValues['quick-html'].value
  const text = p.bodyValues['quick-text'].value
  assert.ok(html.includes('&lt;明天&gt;'))
  assert.ok(!html.includes('<明天>'))
  assert.ok(html.includes('mail-signature'))
  assert.equal((html.match(/mail-signature/g) ?? []).length, 1)
  assert.ok(text.includes('收到，<明天>见'))
  assert.ok(text.includes('-- \n张伟 · NexAdmin'))
})

test('无主题/无引用时不造出空尖括号', () => {
  const p = buildQuickReplyPayload({ ...input, subject: '', messageId: [], references: [], signature: null })
  assert.equal(p.subject, 'Re:')
  assert.deepEqual(p.references, [])
  assert.equal(p.bodyValues['quick-html'].value.includes('mail-signature'), false)
})
