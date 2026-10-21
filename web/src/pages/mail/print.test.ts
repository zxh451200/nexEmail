/**
 * 打印头部的闸：主题/发件人/收件人/时间里的 HTML 必须被转义；
 * 空字段不占一行，避免打印出一排空标签。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { printHeaderHtml } from './print.ts'

const labels = { from: '发件人', to: '收件人', date: '时间' }

test('注入字符串被转义', () => {
  const html = printHeaderHtml({
    subject: '<img src=x onerror=alert(1)>',
    from: '"A" <a@example.test>',
    to: 'b@example.test',
    date: '2026/03/20',
    labels,
  })
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!html.includes('<img'))
  assert.ok(html.includes('&quot;A&quot; &lt;a@example.test&gt;'))
})

test('空收件人/时间不生成空行', () => {
  const html = printHeaderHtml({ subject: 'Hi', from: 'a@example.test', to: '', date: '', labels })
  assert.equal((html.match(/收件人/g) ?? []).length, 0)
  assert.equal((html.match(/时间/g) ?? []).length, 0)
  assert.ok(html.includes('发件人'))
})
