/**
 * 列表快捷键的闸：输入态与带修饰键时一个都不能触发；
 * 键位表必须与界面提示一致，不允许“提示写了 u、实际没接”。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailKeyAction, toggledSeen } from './keyboard.ts'

test('基础键位映射', () => {
  assert.equal(mailKeyAction({ key: 'j' }), 'next')
  assert.equal(mailKeyAction({ key: 'k' }), 'prev')
  assert.equal(mailKeyAction({ key: 'x' }), 'toggleSelect')
  assert.equal(mailKeyAction({ key: 'u' }), 'toggleSeen')
  assert.equal(mailKeyAction({ key: 's' }), 'toggleFlag')
  assert.equal(mailKeyAction({ key: 'r' }), 'reply')
  assert.equal(mailKeyAction({ key: '/' }), 'search')
  assert.equal(mailKeyAction({ key: 'Escape' }), 'close')
})

test('输入框内不抢键', () => {
  for (const key of ['j', 'k', 'x', 'u', 's', 'r', '/']) {
    assert.equal(mailKeyAction({ key, editable: true }), null)
  }
})

test('Ctrl/Alt/Meta 组合键不触发', () => {
  assert.equal(mailKeyAction({ key: 'j', modified: true }), null)
  assert.equal(mailKeyAction({ key: 's', modified: true }), null)
})

test('u 键切换方向：未读→已读、已读→未读（防符号写反）', () => {
  assert.equal(toggledSeen(false), true)
  assert.equal(toggledSeen(true), false)
})

test('未定义的键不回落到任何动作', () => {
  assert.equal(mailKeyAction({ key: 'a' }), null)
  assert.equal(mailKeyAction({ key: 'Enter' }), null)
})
