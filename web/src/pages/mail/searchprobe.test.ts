import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probeTokenFrom, searchIndexVerdict } from './searchprobe.ts'

test('probeTokenFrom：去掉 Re:/Fwd: 前缀，取最长的一段字母或数字', () => {
  assert.equal(probeTokenFrom('Re: Q1 版本排期确认'), '版本排期确认')
  assert.equal(probeTokenFrom('Fwd: Weekly Report 2026'), 'Weekly')
  assert.equal(probeTokenFrom('AW: invoice-20260320'), 'invoice')
})

test('probeTokenFrom：停顿词不当探针，短词直接放弃', () => {
  assert.equal(probeTokenFrom('Re: The Update'), 'Update')
  assert.equal(probeTokenFrom('Re: hi'), null, '不足 4 个字符的词在全文索引里噪声太大')
  assert.equal(probeTokenFrom(''), null)
  assert.equal(probeTokenFrom(null), null)
})

test('searchIndexVerdict：只有"文件夹有邮件 + 有探针词 + 搜不到"才能判索引坏了', () => {
  assert.equal(searchIndexVerdict({ folderHasMail: false, token: 'abc', hits: 0 }), 'inconclusive', '空文件夹证明不了什么')
  assert.equal(searchIndexVerdict({ folderHasMail: true, token: null, hits: 0 }), 'inconclusive', '没有可用的探针词就不能判')
  assert.equal(searchIndexVerdict({ folderHasMail: true, token: '版本排期确认', hits: 0 }), 'broken')
  assert.equal(searchIndexVerdict({ folderHasMail: true, token: '版本排期确认', hits: 1 }), 'ok')
})
