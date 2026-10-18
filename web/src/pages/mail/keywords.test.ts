/**
 * keywords.ts 的自检：JMAP 关键字键名与「挑哪个账号」的规则。
 * 运行：cd web && node --test src/pages/mail/
 *
 * 这条闸是给真实缺陷补的：`keywords['\Flagged']` 在 JS 里等于 `keywords['Flagged']`
 * （单反斜杠转义被吃掉），而 JMAP 下发的键名是 `\Flagged`，于是标星/已回复/已转发
 * 三个标签永远不显示，而且 mock 与真后端都不会因此报错。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createdIdOf, exceedsAttachmentLimit, firstUsableAccount, isFlagged, isUnread, keywordsLabel, sessionHasCapability, setWriteFailed, vacationSetOutcome } from './keywords.ts'

const idt = (k: string) => k

test('JMAP 键名带反斜杠：\\Flagged 才认，写成 Flagged 不算（防转义被吃掉）', () => {
  const labels = keywordsLabel({ '\\Flagged': true, '\\Answered': true, '\\Forwarded': true }, idt)
  assert.deepEqual(labels, ['mail.tag.flagged', 'mail.tag.answered', 'mail.tag.forwarded'])

  // 少了那个反斜杠就一个都不该命中 —— 这条就是当初的 bug 本身
  assert.deepEqual(keywordsLabel({ 'Flagged': true, 'Answered': true, 'Forwarded': true } as never, idt), [])
  assert.deepEqual(keywordsLabel(undefined, idt), [])
  assert.deepEqual(keywordsLabel({ '$junk': true }, idt), ['mail.tag.junk'])
})

test('未读与标星判定只看 \\Seen / \\Flagged 两个真键', () => {
  assert.equal(isUnread({ keywords: { '\\Seen': true } } as never), false)
  assert.equal(isUnread({ keywords: { 'Seen': true } } as never), true)
  assert.equal(isUnread({} as never), true)
  assert.equal(isUnread(undefined), false)
  assert.equal(isFlagged({ keywords: { '\\Flagged': true } } as never), true)
  assert.equal(isFlagged({ keywords: { '\\Flagged': false } } as never), false)
})

test('能力判定按精确键名，不做前缀匹配', () => {
  const s = (caps: Record<string, unknown>) => ({ capabilities: caps } as never)
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:vacationresponse': {} }), 'urn:ietf:params:jmap:vacationresponse'), true)
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:mail': {} }), 'urn:ietf:params:jmap:vacationresponse'), false)
  // 前缀陷阱：只有 :mail 时不能算支持 :mail-xxx
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:mail': {} }), 'urn:ietf:params:jmap:mail-extended'), false)
  assert.equal(sessionHasCapability(undefined, 'urn:ietf:params:jmap:mail'), false)
  assert.equal(sessionHasCapability(s({ 'urn:ietf:params:jmap:mail': {} }), ''), false)
})

test('firstUsableAccount 跳过没开通的行，不看列表第一位', () => {
  const mk = (id: string, acc: string, provisioned: boolean) =>
    ({ id, email: `${id}@x.test`, stalwartAccountId: acc, provisioned, displayName: id, quotaMb: 0, status: '1' })

  assert.equal(firstUsableAccount([mk('a', '', false), mk('b', 'prin-b', false), mk('c', 'prin-c', true)])?.id, 'c')
  // 有账号 id 但 provisioned=false（台账里还没有凭据）不能选
  assert.equal(firstUsableAccount([mk('b', 'prin-b', false)]), undefined)
  // provisioned=true 却没有账号 id 是脏数据，同样不能选
  assert.equal(firstUsableAccount([mk('d', '', true)]), undefined)
  assert.equal(firstUsableAccount([]), undefined)
  assert.equal(firstUsableAccount(undefined), undefined)
})

test('附件只在知道上限时本地拦，不知道就交给代理拒', () => {
  const MB = 1024 * 1024
  assert.equal(exceedsAttachmentLimit(26 * MB, 25 * MB), true)
  // 边界：正好等于上限要放行（代理也是「大于才拒」，前端不许比代理更严）
  assert.equal(exceedsAttachmentLimit(25 * MB, 25 * MB), false)
  assert.equal(exceedsAttachmentLimit(24 * MB, 25 * MB), false)
  // 老后端没下发上限：不许自己编一个数字把人拦下
  assert.equal(exceedsAttachmentLimit(500 * MB, undefined), false)
  assert.equal(exceedsAttachmentLimit(500 * MB, 0), false)
})

test('休假回复写入的成败按实测形状判：updated 的键在不在，不是值真不真', () => {
  // 实测成功形态（Stalwart 0.16.26）：updated:{singleton:null}
  assert.deepEqual(vacationSetOutcome({ updated: { singleton: null } }, 'singleton'), { ok: true, id: 'singleton' })
  // 真值判断会把这条成功读成失败，所以这里必须仍然 ok
  assert.equal(vacationSetOutcome({ updated: { singleton: null } }, 'singleton').ok, true)
  // 对象级失败：方法 ok，原因在 notUpdated 里 —— 必须判失败
  assert.equal(vacationSetOutcome({ updated: {}, notUpdated: { singleton: { type: 'invalidProperties' } } }, 'singleton').ok, false)
  // 什么都没回（只回 newState）同样算失败：不许把「没报错」当成「写进去了」
  assert.equal(vacationSetOutcome({}, 'singleton').ok, false)
  // 首轮没有既有 id：走 create，created 的键是调用点给的别名 'vacation'，值里才带真 id
  assert.deepEqual(vacationSetOutcome({ created: { vacation: { id: 'singleton' } } }, null), { ok: true, id: 'singleton' })
  assert.equal(vacationSetOutcome({ created: {}, notCreated: { vacation: { type: 'serverNotConfigured' } } }, null).ok, false)
  assert.equal(vacationSetOutcome({ created: {} }, null).ok, false)
})

test('JMAP 写操作：没抛错不等于写进去了', () => {
  // create 成功：created 里有这个别名（值长什么样不管）
  assert.equal(setWriteFailed({ created: { submission: { id: 's1' } } }, 'submission', 'create').failed, false)
  // create 被拒：方法 ok，原因在 notCreated 里 —— 必须判失败，并且把原因带出来
  const denied = setWriteFailed({ created: {}, notCreated: { submission: { type: 'invalidProperties' } } }, 'submission', 'create')
  assert.equal(denied.failed, true)
  assert.equal(denied.reason, 'invalidProperties')
  // 什么都没回（只有 newState）也算失败：不给「静默没保存」留活路
  assert.equal(setWriteFailed({}, 'draft-1', 'create').failed, true)
  // created 里只有**别人的**别名：这次写没落地，不能因为「created 非空」就放行
  assert.equal(setWriteFailed({ created: { 'other-alias': { id: 'e9' } } }, 'draft-1', 'create').failed, true)
  assert.equal(setWriteFailed({ created: { 'draft-1': { id: 'e9' } } }, 'draft-1', 'create').failed, false)
})

test('createdIdOf：键在但抠不出 id 也算失败（否则草稿会重复创建）', () => {
  assert.deepEqual(createdIdOf({ created: { d1: { id: 'em-1' } } }, 'd1'), { ok: true, id: 'em-1' })
  assert.deepEqual(createdIdOf({ created: { d1: 'em-2' } }, 'd1'), { ok: true, id: 'em-2' })
  assert.equal(createdIdOf({ created: { d1: null } }, 'd1').ok, false)
  assert.equal(createdIdOf({ created: { d1: {} } }, 'd1').ok, false)
  assert.equal(createdIdOf({ created: { other: { id: 'x' } } }, 'd1').ok, false)
  assert.equal(createdIdOf({ created: { d1: { id: '' } } }, 'd1').ok, false)
  const denied = createdIdOf({ created: {}, notCreated: { d1: { type: 'invalidProperties' } } }, 'd1')
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'invalidProperties')
  // update：实测成功形态是 updated:{<id>:null}，值为 null 仍是成功
  assert.equal(setWriteFailed({ updated: { 'e1': null } }, 'e1', 'update').failed, false)
  assert.equal(setWriteFailed({ updated: {}, notUpdated: { e1: { type: 'ifInStateMismatch' } } }, 'e1', 'update').failed, true)
  assert.equal(setWriteFailed({}, 'e1', 'update').failed, true)
})

test('边界：别人的失败不算到我头上，脏数据不放行', () => {
  // 批量写里 notUpdated 只有别的 id：本次的键在 updated 里 ⇒ 本次成功
  assert.equal(setWriteFailed({ updated: { e1: null }, notUpdated: { e2: { type: 'serverUnavailable' } } }, 'e1', 'update').failed, false)
  // 本次的键两处都没有 ⇒ 没有写入证据，仍算失败
  assert.equal(setWriteFailed({ updated: {}, notUpdated: { e2: {} } }, 'e1', 'update').failed, true)
  // alias 缺失时不擅自判定
  assert.equal(setWriteFailed({ notUpdated: { e2: {} } }, null, 'update').failed, false)

  // VacationResponse：别人的键不影响本次判定
  assert.equal(vacationSetOutcome({ updated: { singleton: null }, notUpdated: { other: {} } }, 'singleton').ok, true)
  assert.equal(vacationSetOutcome({ updated: {}, notUpdated: { singleton: { type: 'invalidProperties' } } }, 'singleton').ok, false)

  // 上限为负/NaN 属于配置坏掉，此时不许前端替代理做主
  assert.equal(exceedsAttachmentLimit(1024, -1), false)
  assert.equal(exceedsAttachmentLimit(Number.NaN, 1024), false)

  // 只填空白的 accountId 是脏数据：不能当可用行（否则进页面就是一片 403）
  const dirty = { id: '1', email: 'a@x.test', stalwartAccountId: '   ', provisioned: true, displayName: '', quotaMb: 0, status: '1' }
  assert.equal(firstUsableAccount([dirty]), undefined)
})
