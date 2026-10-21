/**
 * 纯文本写信的闸：转义不能漏、纯文本模式不能用旧 HTML、富文本模式保持原 HTML。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bodySource, textToHtml } from './composebody.ts'

test('纯文本转 HTML：转义标签/实体，换行变 br', () => {
  assert.equal(textToHtml('a < b & c\n第二行'), '<div>a &lt; b &amp; c<br>第二行</div>')
  assert.equal(textToHtml('"><script>alert(1)</script>'), '<div>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</div>')
  assert.equal(textToHtml(''), '')
})

test('纯文本模式只用 text 生成 HTML，旧的 html 不能漏出去', () => {
  const out = bodySource(true, '<p>删掉的旧正文</p>', '新正文', (h) => h)
  assert.deepEqual(out, { html: '<div>新正文</div>', text: '新正文' })
})

test('富文本模式保留 html；text 缺省时用转换结果兜底', () => {
  assert.deepEqual(bodySource(false, '<p>正文</p>', '', (h) => h.replace(/<[^>]+>/g, '')), {
    html: '<p>正文</p>',
    text: '正文',
  })
  assert.deepEqual(bodySource(false, '<p>正文</p>', '手改的纯文本', () => 'ignored'), {
    html: '<p>正文</p>',
    text: '手改的纯文本',
  })
})
