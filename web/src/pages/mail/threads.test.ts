/**
 * 线程建树自检用例。
 * 运行：cd web && node --test src/pages/mail/threads.test.ts
 * 与框架既有约定一致（web/src/framework/router/merge.test.ts 用 node:test + node:assert/strict），
 * 项目没装 vitest，所以不引入新测试框架。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildThreadTree, buildThreadTrees, flattenForReading, threadRows } from './threads.ts'
import type { ThreadEmailInput } from './threads.ts'

const T1 = '2025-03-01T08:00:00.000Z'
const T2 = '2025-03-01T09:00:00.000Z'
const T3 = '2025-03-01T10:00:00.000Z'
const T4 = '2025-03-01T11:00:00.000Z'

test('服务器给每封各自 threadId 时，仍按引用并成一个线程（实测 Stalwart 就是这样）', () => {
  // 真机形状：inReplyTo/references 读得回来、也写进了 MIME 头，但 threadId 各给各的。
  // 只按 threadId 分桶的话这三封会变成三个线程，回复永远挂不到父邮件下面。
  const emails: ThreadEmailInput[] = [
    { id: 'r', threadId: 'th-root', messageId: ['<a@x.com>'], receivedAt: T1, subject: '排期' },
    { id: 'p', threadId: 'th-p', messageId: ['<b@x.com>'], inReplyTo: ['<a@x.com>'], references: ['<a@x.com>'], receivedAt: T2 },
    { id: 'q', threadId: 'th-q', messageId: ['<c@x.com>'], inReplyTo: ['<b@x.com>'], references: ['<a@x.com>', '<b@x.com>'], receivedAt: T3 },
  ]
  const trees = buildThreadTrees(emails)
  assert.equal(trees.length, 1, `三封本是一家却被 threadId 拆成 ${trees.length} 组`)
  assert.equal(trees[0].emailIds.length, 3)
  assert.deepEqual(trees[0].roots, ['r'], '根必须是最早那封，不是各自成根')
  assert.equal(trees[0].nodes['q'].depth, 2)
})

test('互不引用的邮件不许被合并：分组数就是线程数', () => {
  const emails: ThreadEmailInput[] = [
    { id: 'a', threadId: 'th1', messageId: ['<a@x.com>'], receivedAt: T1 },
    { id: 'b', threadId: 'th2', messageId: ['<b@x.com>'], receivedAt: T2 },
    { id: 'c', threadId: 'th3', messageId: ['<c@x.com>'], inReplyTo: ['<zz@elsewhere.com>'], receivedAt: T3 },
  ]
  const trees = buildThreadTrees(emails)
  assert.equal(trees.length, 3, `引用指向本批之外的邮件不该把三家并成一家：${trees.length}`)
})

test('跨桶的环形引用：并成一组、不死循环、不丢邮件', () => {
  const trees = buildThreadTrees([
    { id: 'x', threadId: 'thX', messageId: ['<x@x.com>'], references: ['<y@x.com>'], receivedAt: T1 },
    { id: 'y', threadId: 'thY', messageId: ['<y@x.com>'], references: ['<x@x.com>'], receivedAt: T2 },
  ])
  assert.equal(trees.length, 1, '互相引用的两封必须并成一个线程')
  assert.deepEqual(trees[0].emailIds, ['x', 'y'], '一封都不许丢')
  assert.deepEqual(trees[0].roots, ['x'], '断环后只能有一个根')
  assert.equal(trees[0].nodes['y'].parentId, 'x')
  assert.equal(trees[0].newestId, 'y', '展开的必须是最新那封，其余折叠')
  assert.deepEqual(trees[0].collapsedIds, ['x'])
  // cycles 是空的：父候选按 references 顺序取第一个能用的，回头边是「被忽略」而不是「判成环」，
  // 只有两封互相都被选中才会进 cycles。这里按实测形状钉住，别把它当成断环证据。
  assert.deepEqual(trees[0].cycles, [])
})

test('同线程多封：按 references 串成链，最新一封展开、其余折叠计数', () => {
  const emails: ThreadEmailInput[] = [
    { id: 'e1', threadId: 'th1', messageId: ['<a@x.com>'], receivedAt: T1, subject: '项目排期' },
    { id: 'e2', threadId: 'th1', messageId: ['<b@x.com>'], inReplyTo: ['<a@x.com>'], references: ['<a@x.com>'], receivedAt: T2 },
    { id: 'e3', threadId: 'th1', messageId: ['<c@x.com>'], inReplyTo: ['<b@x.com>'], references: ['<a@x.com>', '<b@x.com>'], receivedAt: T3 },
  ]
  const tree = buildThreadTree(emails)

  assert.equal(tree.threadId, 'th1')
  assert.deepEqual(tree.emailIds, ['e1', 'e2', 'e3'])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0], 'e1')
  assert.equal(tree.nodes.e2.parentId, 'e1')
  assert.equal(tree.nodes.e3.parentId, 'e2')
  assert.equal(tree.nodes.e1.depth, 0)
  assert.equal(tree.nodes.e2.depth, 1)
  assert.equal(tree.nodes.e3.depth, 2)
  assert.equal(tree.newestId, 'e3')
  assert.equal(tree.collapsedCount, 2)
  assert.deepEqual(tree.collapsedIds, ['e1', 'e2'])
  assert.deepEqual(tree.cycles, [])
  assert.deepEqual(tree.orphans, [])

  const [row] = threadRows([tree])
  assert.equal(row.hasChildren, true)
  // 阅读顺序：折叠的旧邮件在前，展开的最新一封在最后
  assert.deepEqual(flattenForReading(row), ['e1', 'e2', 'e3'])
})

test('缺失父引用：父邮件不在本邮箱时退化为根，邮件不丢', () => {
  const emails: ThreadEmailInput[] = [
    // 引用了线程里不存在的 <root@other.com>
    { id: 'e2', threadId: 'th2', messageId: ['<b@x.com>'], inReplyTo: ['<root@other.com>'], references: ['<root@other.com>'], receivedAt: T2 },
    { id: 'e3', threadId: 'th2', messageId: ['<c@x.com>'], inReplyTo: ['<b@x.com>'], references: ['<root@other.com>', '<b@x.com>'], receivedAt: T3 },
  ]
  const tree = buildThreadTree(emails)

  assert.equal(tree.nodes.e2.parentId, null)
  assert.ok(tree.roots.includes('e2'))
  assert.equal(tree.nodes.e3.parentId, 'e2')
  // 全部邮件仍在列表里，一个都没因为找不到父而消失
  assert.deepEqual([...tree.emailIds].sort(), ['e2', 'e3'])
  assert.deepEqual(tree.orphans, ['e2'])
})

test('环形引用：A 引用 B、B 又引用 A —— 不死循环、不丢邮件、不出现互挂', () => {
  const emails: ThreadEmailInput[] = [
    { id: 'eA', threadId: 'th3', messageId: ['<a@x.com>'], inReplyTo: ['<b@x.com>'], references: ['<b@x.com>'], receivedAt: T1 },
    { id: 'eB', threadId: 'th3', messageId: ['<b@x.com>'], inReplyTo: ['<a@x.com>'], references: ['<a@x.com>'], receivedAt: T2 },
    { id: 'eC', threadId: 'th3', messageId: ['<c@x.com>'], inReplyTo: ['<b@x.com>'], references: ['<a@x.com>', '<b@x.com>'], receivedAt: T3 },
  ]
  // 只要求：能终止、结果自洽
  const tree = buildThreadTree(emails)

  assert.deepEqual([...tree.emailIds].sort(), ['eA', 'eB', 'eC'])
  // 任何节点都不是自己的父
  for (const node of Object.values(tree.nodes)) assert.notEqual(node.parentId, node.emailId)
  // 父子不能互挂（A→B 且 B→A）
  for (const node of Object.values(tree.nodes)) {
    if (!node.parentId) continue
    assert.notEqual(tree.nodes[node.parentId].parentId, node.emailId, `${node.emailId} 与父节点互挂`)
  }
  // 沿父链上溯必然终止（环已断开）
  for (const id of tree.emailIds) {
    const seen = new Set<string>()
    let cur: string | null = id
    while (cur) {
      assert.ok(!seen.has(cur), `父链出现环：${id}`)
      seen.add(cur)
      cur = tree.nodes[cur].parentId
      assert.ok(seen.size <= tree.emailIds.length, '父链长度超过邮件数')
    }
  }
  // 时间更早的 eA 应当成为根，eB 挂在 eA 下（父邮件不晚于子邮件）
  assert.equal(tree.nodes.eA.parentId, null)
  assert.equal(tree.nodes.eB.parentId, 'eA')
  assert.equal(tree.nodes.eC.parentId, 'eB')
  assert.ok(tree.roots.includes('eA'))
  assert.equal(tree.newestId, 'eC')
  assert.equal(tree.collapsedCount, 2)
})

test('同时间戳互挂：两封同一秒互相引用也只保留一个根', () => {
  const tree = buildThreadTree([
    { id: 'm1', threadId: 'th3b', messageId: ['<m1@x.com>'], references: ['<m2@x.com>'], receivedAt: T2 },
    { id: 'm2', threadId: 'th3b', messageId: ['<m2@x.com>'], references: ['<m1@x.com>'], receivedAt: T2 },
  ])
  assert.equal(tree.roots.length, 1)
  assert.deepEqual([...tree.emailIds].sort(), ['m1', 'm2'])
  // 只可能有一个方向连边，另一个被判定为环并记录
  const edges = [tree.nodes.m1.parentId === 'm2', tree.nodes.m2.parentId === 'm1']
  assert.ok(!(edges[0] && edges[1]), '两个节点互挂')
  assert.ok(tree.cycles.length >= 1, '应记录被断开的环')
})

test('自引用不死循环', () => {
  const tree = buildThreadTree([
    { id: 'e1', threadId: 'th4', messageId: ['<a@x.com>'], inReplyTo: ['<a@x.com>'], references: ['<a@x.com>'], receivedAt: T1 },
  ])
  assert.equal(tree.nodes.e1.parentId, null)
  assert.equal(tree.newestId, 'e1')
  assert.equal(tree.collapsedCount, 0)
})

test('乱序输入：先给最新的邮件也能正确建树与排序', () => {
  const emails: ThreadEmailInput[] = [
    { id: 'e3', threadId: 'th5', messageId: ['<c@x.com>'], references: ['<a@x.com>', '<b@x.com>'], receivedAt: T3 },
    { id: 'e1', threadId: 'th5', messageId: ['<a@x.com>'], receivedAt: T1 },
    { id: 'e2', threadId: 'th5', messageId: ['<b@x.com>'], references: ['<a@x.com>'], receivedAt: T2 },
  ]
  const tree = buildThreadTree(emails)
  assert.deepEqual(tree.emailIds, ['e1', 'e2', 'e3'])
  assert.equal(tree.newestId, 'e3')
  assert.equal(tree.nodes.e2.parentId, 'e1')
  assert.equal(tree.nodes.e3.parentId, 'e2')
})

test('多线程：分组互不串线，列表按最新时间倒序', () => {
  const trees = buildThreadTrees([
    { id: 'x1', threadId: 'tx', messageId: ['<x1@x.com>'], receivedAt: T1 },
    { id: 'y1', threadId: 'ty', messageId: ['<y1@x.com>'], receivedAt: T4 },
    { id: 'y2', threadId: 'ty', messageId: ['<y2@x.com>'], references: ['<y1@x.com>'], receivedAt: T3 },
    { id: 'z1', threadId: '', messageId: ['<z1@x.com>'], receivedAt: T2 },
  ])
  assert.equal(trees.length, 3)
  assert.equal(trees[0].threadId, 'ty')
  assert.equal(trees[0].newestId, 'y1')
  assert.equal(trees[0].collapsedCount, 1)
  assert.equal(trees[1].threadId, 'z1') // 无 threadId 自成线程，不丢
  assert.equal(trees[2].threadId, 'tx')
})

test('Message-ID 带尖括号/空白/大小写差异也能匹配', () => {
  const tree = buildThreadTree([
    { id: 'e1', threadId: 'th6', messageId: [' <A@X.com> '], receivedAt: T1 },
    { id: 'e2', threadId: 'th6', messageId: ['<b@x.com>'], references: ['a@x.com'], receivedAt: T2 },
  ])
  assert.equal(tree.nodes.e2.parentId, 'e1')
})
