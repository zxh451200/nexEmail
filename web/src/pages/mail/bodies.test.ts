/**
 * bodies.ts 的自检。运行：cd web && node --test src/pages/mail/
 *
 * 盯的是真机实测形状：`bodyValues` 恒空、正文只在部件的 `blobId` 里。
 * 旧实现 `pickBodyParts` 只查 bodyValues，于是这条路上没有任何闸——
 * 「阅读区在真机上是空白」这件事只能靠人肉发现。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveBodyTexts } from './bodies.ts'
import type { Email, EmailBodyPart } from './api.ts'

/** 记录调了哪些部件，用来断言「不该发网络的时候没发」 */
function recorder(map: Record<string, string>) {
  const seen: string[] = []
  const fetchPart = async (part: EmailBodyPart) => {
    seen.push(String(part.blobId))
    return map[String(part.blobId)] ?? ''
  }
  return { fetchPart, seen }
}

test('真机形状（bodyValues 是空 map）：正文从部件 blobId 下载出来', async () => {
  const email = {
    id: '1',
    textBody: [{ partId: '1', blobId: 'blobT', type: 'text/plain', size: 19, charset: 'utf-8' }],
    htmlBody: [{ partId: '2', blobId: 'blobH', type: 'text/html', size: 25, charset: 'utf-8' }],
    bodyValues: {},
  } as unknown as Email
  const { fetchPart, seen } = recorder({ blobT: '纯文本正文', blobH: '<p>HTML 正文</p>' })
  const out = await resolveBodyTexts(email, fetchPart)
  assert.deepEqual(out, { html: '<p>HTML 正文</p>', text: '纯文本正文' })
  assert.deepEqual(seen.sort(), ['blobH', 'blobT'], `两侧各取一次：${JSON.stringify(seen)}`)
})

test('bodyValues 有值时不发网络（兼容会给值的服务器与 mock）', async () => {
  const email = {
    id: '1',
    textBody: [{ partId: 't', blobId: 'blobT', type: 'text/plain' }],
    bodyValues: { t: { partId: 't', value: '直接给值的正文' } },
  } as unknown as Email
  const { fetchPart, seen } = recorder({ blobT: '不该被取到' })
  const out = await resolveBodyTexts(email, fetchPart)
  assert.equal(out.text, '直接给值的正文')
  assert.deepEqual(seen, [], `有值还下载就是白付一次请求：${JSON.stringify(seen)}`)
})

test('只有一个 text/html 叶子时，纯文本侧绝不交出 HTML', async () => {
  // 实测：只有 html 部件的邮件，服务器把同一个部件同时放进 textBody 和 htmlBody（partId 都是 "0"）
  const leaf = { partId: '0', blobId: 'blobH', type: 'text/html', size: 20 }
  const email = { id: '1', textBody: [leaf], htmlBody: [leaf], bodyValues: {} } as unknown as Email
  const { fetchPart } = recorder({ blobH: '<p>只此一份 html</p>' })
  const out = await resolveBodyTexts(email, fetchPart)
  assert.equal(out.html, '<p>只此一份 html</p>')
  assert.equal(out.text, '', `纯文本侧拿到 HTML 会让引用块变成一屏标签：${JSON.stringify(out.text)}`)
})

test('第一个部件取到空白时继续找下一个，而不是就此放弃', async () => {
  const email = {
    id: '1',
    textBody: [
      { partId: '1', blobId: 'empty', type: 'text/plain' },
      { partId: '2', blobId: 'second', type: 'text/plain' },
    ],
    bodyValues: {},
  } as unknown as Email
  const { fetchPart } = recorder({ empty: '   \n ', second: '第二部件有内容' })
  const out = await resolveBodyTexts(email, fetchPart)
  assert.equal(out.text, '第二部件有内容')
})

test('部件既没值也没 blobId：空串，且一次请求都不发', async () => {
  const email = { id: '1', textBody: [{ partId: 't', type: 'text/plain' }], bodyValues: {} } as unknown as Email
  const { fetchPart, seen } = recorder({})
  const out = await resolveBodyTexts(email, fetchPart)
  assert.deepEqual(out, { html: '', text: '' })
  assert.deepEqual(seen, [])
})

test('取不到就什么也不编：fetcher 返回空串时结果必须是空串', async () => {
  // 这一条盯着旧 bug 的另一半——宁可空白，也不许退回主题/收件人冒充正文
  const email = {
    id: '1',
    subject: '排期确认',
    textBody: [{ partId: '1', blobId: 'gone', type: 'text/plain' }],
    bodyValues: {},
  } as unknown as Email
  const { fetchPart } = recorder({})
  const out = await resolveBodyTexts(email, fetchPart)
  assert.deepEqual(out, { html: '', text: '' })
})

test('邮件为 null/undefined 时返回空对象（调用点可以不判空）', async () => {
  const { fetchPart } = recorder({})
  assert.deepEqual(await resolveBodyTexts(null, fetchPart), { html: '', text: '' })
  assert.deepEqual(await resolveBodyTexts(undefined, fetchPart), { html: '', text: '' })
})
