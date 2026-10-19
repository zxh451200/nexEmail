import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  childrenOf,
  destroyRounds,
  descendantsOf,
  doomedMailboxIds,
  folderLabel,
  normalizeMailboxName,
  subtreeScopeIds,
} from './folders.ts'

// 一棵三层树：r ─ a ─ a1，r ─ b，还有与目标无关的 c
const TREE = [
  { id: 'r', parentId: null, name: '根', totalEmails: 1 },
  { id: 'a', parentId: 'r', name: '甲', totalEmails: 2 },
  { id: 'a1', parentId: 'a', name: '甲一', totalEmails: 3 },
  { id: 'b', parentId: 'r', name: '乙', totalEmails: 4 },
  { id: 'c', parentId: null, name: '旁支', totalEmails: 9 },
]
const NAME = (x: { name: string }) => x.name

test('childrenOf 只给直接子级，且不会把自己算进去', () => {
  assert.deepEqual(childrenOf(TREE, 'r').map((x) => x.id).sort(), ['a', 'b'])
  assert.deepEqual(childrenOf(TREE, 'a1'), [])
  // 脏数据：parentId 指自己的那条不许出现两次
  assert.deepEqual(childrenOf([{ id: 'x', parentId: 'x' }, ...TREE], 'x'), [])
})

test('descendantsOf 是后序（最里的先出），且不含自己、不含旁支', () => {
  assert.deepEqual(descendantsOf(TREE, 'r').map((x) => x.id), ['a1', 'a', 'b'])
  assert.deepEqual(descendantsOf(TREE, 'a').map((x) => x.id), ['a1'])
  assert.deepEqual(descendantsOf(TREE, 'nope'), [])
})

test('destroyRounds：一层层剥，每轮删的都必须在那一刻没有子级', () => {
  const rounds = destroyRounds(TREE, 'r')
  assert.deepEqual(rounds, [['a1', 'b'], ['a'], ['r']])
  // 逐轮核验不变式：本轮每个 id 在"剩下的待删集合"里都不能还有孩子
  const remaining = new Set(['r', 'a', 'a1', 'b'])
  for (const round of rounds) {
    for (const id of round) {
      assert.equal(TREE.some((mb) => mb.parentId === id && remaining.has(mb.id) && mb.id !== id), false, `${id} 在这一轮还有子级，上游会回 mailboxHasChild`)
    }
    for (const id of round) remaining.delete(id)
  }
  assert.equal(remaining.size, 0, '有该删的没排进任何一轮')
})

test('destroyRounds：叶子邮箱一轮就够；不存在的 id 不给轮次', () => {
  assert.deepEqual(destroyRounds(TREE, 'b'), [['b']])
  assert.deepEqual(destroyRounds(TREE, 'a1'), [['a1']])
  assert.deepEqual(destroyRounds(TREE, 'ghost'), [])
})

test('destroyRounds：环状脏数据不许死循环，也不能漏 id', () => {
  const dirty = [{ id: 'p', parentId: 'q' }, { id: 'q', parentId: 'p' }]
  const rounds = destroyRounds(dirty, 'p')
  assert.deepEqual(rounds.flat().sort(), ['p', 'q'])
})

test('doomedMailboxIds：删一个夹会被牵连的全部邮箱，后序且不含旁支', () => {
  assert.deepEqual(doomedMailboxIds(TREE, 'r'), ['a1', 'a', 'b', 'r'])
  assert.deepEqual(doomedMailboxIds(TREE, 'a'), ['a1', 'a'])
  assert.deepEqual(doomedMailboxIds(TREE, 'b'), ['b'])
  assert.equal(doomedMailboxIds(TREE, 'r').includes('c'), false, '旁支不该被卷进来')
  assert.deepEqual(doomedMailboxIds(TREE, 'ghost'), [])
  // 与 destroyRounds 必须说的是同一批 id，否则清了邮件却漏删邮箱
  assert.deepEqual(doomedMailboxIds(TREE, 'r').slice().sort(), destroyRounds(TREE, 'r').flat().slice().sort())
})

test('folderLabel 给出「父 / 子」，环状数据也只走一圈', () => {
  assert.equal(folderLabel(TREE, 'a1', NAME), '根 / 甲 / 甲一')
  assert.equal(folderLabel(TREE, 'c', NAME), '旁支')
  const dirty = [{ id: 'p', parentId: 'q', name: 'P' }, { id: 'q', parentId: 'p', name: 'Q' }]
  assert.equal(folderLabel(dirty, 'p', NAME), 'Q / P')
})

test('normalizeMailboxName 只挡空白与压空格，不加没测过的规则', () => {
  assert.equal(normalizeMailboxName('  项目 组  '), '项目 组')
  assert.equal(normalizeMailboxName('   '), null)
  assert.equal(normalizeMailboxName(''), null)
  // 上游对长度/斜杠/重名都没给过承诺，这里不许自己发明限制
  assert.equal(normalizeMailboxName('a/b'), 'a/b')
  assert.equal(normalizeMailboxName('x'.repeat(300))?.length, 300)
})

test('subtreeScopeIds：自己 + 后代；超过上限时明确 capped，绝不悄悄截断', () => {
  assert.deepEqual(subtreeScopeIds(TREE, 'r'), { ids: ['r', 'a1', 'a', 'b'], capped: false })
  assert.deepEqual(subtreeScopeIds(TREE, 'a'), { ids: ['a', 'a1'], capped: false })
  assert.deepEqual(subtreeScopeIds(TREE, 'c'), { ids: ['c'], capped: false })
  const capped = subtreeScopeIds(TREE, 'r', 2)
  assert.equal(capped.capped, true)
  assert.equal(capped.ids.length, 2)
  assert.equal(subtreeScopeIds(TREE, 'r').ids.includes('c'), false, '旁支不该进范围')
})
