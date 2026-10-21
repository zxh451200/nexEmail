/**
 * 外部发件人判定的闸。
 * 本账号/别名同域算内部；其它域算外部；显示名里写着自己的域、地址却在别处单独标 spoof。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { senderRelation } from './sender.ts'

const own = ['zhangwei@nexmail.dev', 'zhangwei.alias@nexmail.dev']

test('本域与别名的域都算内部发件人', () => {
  assert.equal(senderRelation({ email: 'li@nexmail.dev' }, own).kind, 'internal')
  assert.equal(senderRelation({ email: 'someone@NEXMAIL.dev' }, own).kind, 'internal')
})

test('其它域算外部，并带出实际域名', () => {
  const rel = senderRelation({ name: 'Support', email: 'support@stalwart.example' }, own)
  assert.equal(rel.kind, 'external')
  assert.equal(rel.domain, 'stalwart.example')
})

test('显示名冒充本域、地址在别域：标 spoof（不直接下诈骗结论）', () => {
  const rel = senderRelation({ name: 'zhangwei@nexmail.dev', email: 'attacker@evil.example' }, own)
  assert.equal(rel.kind, 'spoof')
  assert.equal(rel.domain, 'evil.example')
})

test('没有地址 / 没有本域清单时不冒充 internal', () => {
  assert.equal(senderRelation(undefined, own).kind, 'unknown')
  assert.equal(senderRelation({ email: 'a@b.example' }, []).kind, 'external')
})
