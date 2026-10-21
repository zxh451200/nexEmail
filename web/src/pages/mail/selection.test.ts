/**
 * Shift 连选的闸：区间必须按可见行顺序、两端都认；锚点不在当前页时只选目标。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draggedSelection, rangeSelection } from './selection.ts'

const visible = ['a', 'b', 'c', 'd', 'e']

test('拖拽已选中的邮件时整批移动；拖未选中的只移动这一封', () => {
  assert.deepEqual(draggedSelection(['a', 'b'], 'a'), ['a', 'b'])
  assert.deepEqual(draggedSelection(['a', 'b'], 'c'), ['c'])
  assert.deepEqual(draggedSelection([], 'c'), ['c'])
})

test('向下连选：包含锚点与目标', () => {
  assert.deepEqual(rangeSelection(visible, 'b', 'd'), ['b', 'c', 'd'])
})

test('向上连选：顺序仍按列表从上到下，不反向返回', () => {
  assert.deepEqual(rangeSelection(visible, 'd', 'b'), ['b', 'c', 'd'])
})

test('点到同一行只返回自己', () => {
  assert.deepEqual(rangeSelection(visible, 'c', 'c'), ['c'])
})

test('没有锚点 / 锚点已不在当前页：只选目标', () => {
  assert.deepEqual(rangeSelection(visible, null, 'd'), ['d'])
  assert.deepEqual(rangeSelection(visible, 'z', 'd'), ['d'])
})

test('目标不在当前页：只返回目标，不凭旧锚点猜范围', () => {
  assert.deepEqual(rangeSelection(visible, 'b', 'zz'), ['zz'])
})
