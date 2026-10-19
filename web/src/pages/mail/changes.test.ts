import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changesArgs, changesFound, type ChangesShape } from './changes.ts'

/**
 * 这两条规则都是 2026-10-19 在真机（Stalwart 0.16.26）上测出来的，
 * 而且各自对应一个已修掉的 V1 缺陷：
 * · 首帧把 null 序列化进 sinceState → 上游 invalidArguments，轮询永久静默失败
 * · 读 `new` 而不是 `created` → 新邮件到达永远判不出 changed
 * 所以断言必须打在**服务器真正看到的那份载荷**上，不能只比对象形状。
 */

test('changesArgs(null) 产出的载荷里根本没有 sinceState 这个键', () => {
  const args = changesArgs(null)
  assert.equal('sinceState' in args, false, '键必须整个省略：传 null 会被上游判 invalidArguments')
  const wire = JSON.stringify({ accountId: 'a', ...args })
  assert.equal(wire.includes('sinceState'), false, `线上载荷不该出现 sinceState，实际 ${wire}`)
  assert.equal(wire, '{"accountId":"a"}')
})

test('changesArgs(已知 state) 才把键带上，且值原样透传', () => {
  const args = changesArgs('s7')
  assert.deepEqual({ ...args }, { sinceState: 's7' })
  const wire = JSON.stringify({ accountId: 'a', ...args })
  assert.equal(wire, '{"accountId":"a","sinceState":"s7"}')
})

test('空串也不是"从头开始"：不能把它当成有效 state 发出去', () => {
  // 实测 "" 与 "init" 都回 invalid JMAP State，所以调用方只能用 null 表示"没有基线"，
  // 不能拿空串冒充。changesArgs 对 null 与非 null 的分岔就是这条契约。
  assert.equal('sinceState' in changesArgs(null), false)
  assert.equal('sinceState' in changesArgs(''), true, '空串必须由服务端报错来教育调用方，而不是被悄悄吞掉')
})

test('changesFound：只有 created 也算变更（新邮件到站的唯一信号）', () => {
  assert.equal(changesFound({ created: ['e1'], updated: [], destroyed: [] }), true)
})

test('changesFound：读不到 created 就等于没有轮询信号', () => {
  // 这一条是反向证据：`new` 不是 JMAP 的字段，历史代码读它，结果恒 false。
  assert.equal(changesFound({ new: ['e1'] } as unknown as ChangesShape), false)
})

test('changesFound：updated / destroyed 各自单独算数，空帧与 null 不算', () => {
  assert.equal(changesFound({ created: [], updated: ['e1'], destroyed: [] }), true)
  assert.equal(changesFound({ created: [], updated: [], destroyed: ['e1'] }), true)
  assert.equal(changesFound({ created: [], updated: [], destroyed: [] }), false)
  assert.equal(changesFound({}), false)
  assert.equal(changesFound(null), false)
  assert.equal(changesFound(undefined), false)
})
