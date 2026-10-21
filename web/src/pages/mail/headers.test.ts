/**
 * 完整信头展示的闸：服务器给的是 `Record<string, string[]>`，
 * 多值不能丢、空值不能占行、顺序要稳定（排障时按字母找）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { headerRows, headerText } from './headers.ts'

test('多值逐条保留，空值与空数组剔除', () => {
  const rows = headerRows({
    from: ['A <a@example.test>'],
    received: ['one', 'two'],
    empty: [],
    blank: [''],
  })
  assert.deepEqual(rows, [
    { name: 'from', values: ['A <a@example.test>'] },
    { name: 'received', values: ['one', 'two'] },
  ])
})

test('按 header 名排序，拼接时每个值一行', () => {
  const rows = headerRows({ subject: ['Hi'], date: ['now'], 'message-id': ['<x@y>'] })
  assert.deepEqual(rows.map((r) => r.name), ['date', 'message-id', 'subject'])
  assert.equal(headerText(rows), 'date: now\nmessage-id: <x@y>\nsubject: Hi')
})

test('没有 headers 时返回空表，而不是伪造一行', () => {
  assert.deepEqual(headerRows(undefined), [])
  assert.deepEqual(headerRows(null), [])
  assert.equal(headerText([]), '')
})
