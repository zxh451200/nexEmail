/**
 * 签名的闸：textSignature 可能带简单 HTML，拼进邮件前必须归一成纯文本再转义；
 * 续写草稿时若正文已含签名，默认不得再追加一份。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendSignature, bodyHasSignature, signatureParts } from './signature.ts'

test('HTML 签名转纯文本，块级标签变换行', () => {
  const sig = signatureParts('<p>张伟 · NexAdmin</p><p>产品部</p>')
  assert.deepEqual(sig, { text: '张伟 · NexAdmin\n产品部', html: '张伟 · NexAdmin<br>产品部' })
})

test('br 变换行，实体解码，HTML 里重新转义', () => {
  const sig = signatureParts('A &amp; B<br>C &lt;D&gt;')
  assert.equal(sig?.text, 'A & B\nC <D>')
  assert.equal(sig?.html, 'A &amp; B<br>C &lt;D&gt;')
})

test('空白/纯标签签名视为没有签名', () => {
  assert.equal(signatureParts(''), null)
  assert.equal(signatureParts('   '), null)
  assert.equal(signatureParts('<p></p>'), null)
})

test('签名拼在正文之后：HTML 转义、纯文本加 -- 分隔；开关关闭时原样返回', () => {
  const sig = signatureParts('张伟 & 产品部')
  assert.deepEqual(appendSignature('<p>正文</p>', '正文', sig, true), {
    html: '<p>正文</p><br><div class="mail-signature">张伟 &amp; 产品部</div>',
    text: '正文\n\n-- \n张伟 & 产品部',
  })
  assert.deepEqual(appendSignature('<p>正文</p>', '正文', sig, false), { html: '<p>正文</p>', text: '正文' })
  assert.deepEqual(appendSignature('', '', null, true), { html: '', text: '' })
})

test('草稿正文已有签名（HTML 或纯文本）时能识别出来', () => {
  const sig = signatureParts('<p>张伟 · NexAdmin</p>')
  assert.equal(bodyHasSignature('<div>正文</div><div>张伟 · NexAdmin</div>', '', sig), true)
  assert.equal(bodyHasSignature('', '正文\n\n--\n张伟 · NexAdmin', sig), true)
  assert.equal(bodyHasSignature('<div>正文</div>', '正文', sig), false)
  assert.equal(bodyHasSignature('anything', 'anything', null), false)
})
