import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasHit, splitHighlight } from './highlight.ts'

test('splitHighlight：命中段与上下文交替切出', () => {
  assert.deepEqual(splitHighlight('Re: 版本排期确认', '排期'), [
    { text: 'Re: 版本', hit: false },
    { text: '排期', hit: true },
    { text: '确认', hit: false },
  ])
})

test('splitHighlight：大小写不敏感，但保留原文的写法', () => {
  const parts = splitHighlight('Quarterly Planning notes', 'PLANNING')
  assert.deepEqual(parts.map((p) => p.text), ['Quarterly ', 'Planning', ' notes'])
  assert.deepEqual(parts.map((p) => p.hit), [false, true, false])
})

test('splitHighlight：多次出现全部标出', () => {
  const parts = splitHighlight('a-b-a-b', 'a')
  assert.deepEqual(parts.filter((p) => p.hit).map((p) => p.text), ['a', 'a'])
  assert.equal(parts.map((p) => p.text).join(''), 'a-b-a-b')
})

test('splitHighlight：没命中、空词、空文本都原样返回且不标红', () => {
  assert.deepEqual(splitHighlight('abc', 'zzz'), [{ text: 'abc', hit: false }])
  assert.deepEqual(splitHighlight('abc', '   '), [{ text: 'abc', hit: false }])
  assert.deepEqual(splitHighlight('', 'a'), [])
  assert.equal(hasHit(splitHighlight('abc', 'zzz')), false)
})

test('splitHighlight：关键词按字面处理，regex 元字符不生效', () => {
  assert.deepEqual(splitHighlight('axb a.b', 'a.b'), [
    { text: 'axb ', hit: false },
    { text: 'a.b', hit: true },
  ])
  assert.equal(hasHit(splitHighlight('axb', 'a.b')), false)
})