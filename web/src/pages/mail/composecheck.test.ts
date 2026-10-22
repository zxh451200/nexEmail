/**
 * 附件遗漏提醒的闸：中英文常见说法要命中，完全没提附件时不能乱弹确认。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mentionsAttachment, shouldWarnMissingAttachment, stripSubjectPrefixes } from './composecheck.ts'

test('中文常见说法命中', () => {
  assert.equal(mentionsAttachment('周会资料', '附件是本周议程，请查收。'), true)
  assert.equal(mentionsAttachment('合同', '详见附件。'), true)
  assert.equal(mentionsAttachment('资料', '附上报价单一份。'), true)
})

test('英文常见说法命中', () => {
  assert.equal(mentionsAttachment('Report', 'Please find attached the report.'), true)
  assert.equal(mentionsAttachment('Invoice', 'See the attachment for details.'), true)
  assert.equal(mentionsAttachment('Docs', 'Enclosed is the signed copy.'), true)
})

test('回复/转发前缀剥掉，正文/主题本身的词保留', () => {
  assert.equal(stripSubjectPrefixes('Re: 资料'), '资料')
  assert.equal(stripSubjectPrefixes('Fwd: Re: 资料'), '资料')
  assert.equal(stripSubjectPrefixes('FW: 附件清单'), '附件清单')
  assert.equal(stripSubjectPrefixes('Regarding 附件'), 'Regarding 附件')
})

test('回复不因继承主题里的“附件”误报；正文提到才报', () => {
  assert.equal(shouldWarnMissingAttachment({ subject: 'Re: 见附件', body: '收到', isReply: true }), false)
  assert.equal(shouldWarnMissingAttachment({ subject: 'Re: 见附件', body: '见附件', isReply: true }), true)
})

test('转发把引用正文纳入判断；新邮件看自己的主题', () => {
  assert.equal(shouldWarnMissingAttachment({ subject: 'Fwd: 资料', body: '', isReply: false, quote: '详见附件。' }), true)
  assert.equal(shouldWarnMissingAttachment({ subject: 'Fwd: 资料', body: '', isReply: false, quote: '收到。' }), false)
  assert.equal(shouldWarnMissingAttachment({ subject: '见附件', body: '', isReply: false }), true)
})

test('没提附件时不提醒', () => {
  assert.equal(mentionsAttachment('会议纪要', '今天讨论了排期和人力。'), false)
  assert.equal(mentionsAttachment('Hello', 'Let us meet tomorrow at 10.'), false)
  assert.equal(mentionsAttachment('', ''), false)
})
