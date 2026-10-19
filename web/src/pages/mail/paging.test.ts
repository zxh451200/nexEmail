import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectPagedIds } from './paging.ts'

/** 假分页器：按页返回，记录每次请求的 position/limit，越界给空页。 */
function fakePages(pages: string[][]) {
  const calls: Array<[number, number]> = []
  const fetchPage = async (position: number, limit: number) => {
    calls.push([position, limit])
    const page = Math.floor(position / limit)
    return pages[page] ?? []
  }
  return { fetchPage, calls }
}

const ids = (n: number, prefix = 'e') => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

test('空邮箱：一次请求拿到空页就停，truncated=false', async () => {
  const { fetchPage, calls } = fakePages([[]])
  assert.deepEqual(await collectPagedIds(fetchPage, 200, 25), { ids: [], truncated: false })
  assert.equal(calls.length, 1)
})

test('正好一整页之后再空：不能因为第一页满了就停下，也不能多问第三页', async () => {
  const { fetchPage, calls } = fakePages([ids(200), []])
  const r = await collectPagedIds(fetchPage, 200, 25)
  assert.equal(r.ids.length, 200)
  assert.equal(r.truncated, false)
  assert.deepEqual(calls, [[0, 200], [200, 200]])
})

test('最后一页不满：拿全、立即停，不再多发一次请求', async () => {
  const { fetchPage, calls } = fakePages([ids(200), ids(200, 'f'), ids(100, 'g')])
  const r = await collectPagedIds(fetchPage, 200, 25)
  assert.equal(r.ids.length, 500)
  assert.equal(r.truncated, false)
  assert.equal(calls.length, 3, '短页就是结尾，第三页之后不该再问')
})

test('触到 maxPages：必须报 truncated，而不是把"只扫了一部分"当成全量', async () => {
  const { fetchPage, calls } = fakePages([ids(200), ids(200, 'f'), ids(200, 'g')])
  const r = await collectPagedIds(fetchPage, 200, 2)
  assert.equal(r.ids.length, 400)
  assert.equal(r.truncated, true)
  assert.equal(calls.length, 2)
})

test('上游重复回同一条 id：去重且靠 position 前进，不会死循环', async () => {
  const { fetchPage } = fakePages([['a', 'a'], ['a', 'a'], ['x']])
  const r = await collectPagedIds(fetchPage, 2, 2)
  // 前两页全是重复，第三页到不了（maxPages=2）→ 只能报 truncated
  assert.deepEqual(r.ids, ['a'])
  assert.equal(r.truncated, true)

  const full = fakePages([['a', 'a'], ['a', 'b']])
  const r2 = await collectPagedIds(full.fetchPage, 2, 3)
  assert.deepEqual(r2.ids, ['a', 'b'])
  assert.equal(r2.truncated, false)
})

test('中途某页抛错：整体 reject，绝不返回"已扫到的那半截"', async () => {
  let n = 0
  const fetchPage = async () => {
    n += 1
    if (n === 2) throw new Error('upstream 503')
    return ids(2, `p${n}`)
  }
  await assert.rejects(() => collectPagedIds(fetchPage, 2, 5), /upstream 503/)
})

test('参数为 0 或负数：不发请求，直接空结果（防止 limit=0 的死循环）', async () => {
  let called = 0
  const fetchPage = async () => {
    called += 1
    return []
  }
  assert.deepEqual(await collectPagedIds(fetchPage, 0, 5), { ids: [], truncated: false })
  assert.deepEqual(await collectPagedIds(fetchPage, 200, 0), { ids: [], truncated: false })
  assert.equal(called, 0)
})
