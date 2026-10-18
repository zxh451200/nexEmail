/**
 * mailaccount/contract.ts 的自检：mock 与页面用的判定必须与 Go 后端逐条对上。
 * 运行：cd web && node --test src/pages/mailaccount/
 *
 * 这些用例盯的是「mock 比后端宽容」那一类缺陷：后端会 400/409 拒绝的输入，
 * 这里必须同样拒绝；后端不认的参数，前端判定也不能替它兜下来。
 * 最后两条直接读 Go 源文件与两份 locale，防的是「改了后端忘了改镜像 / 只加了中文」。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  BAD_REQUEST_MSG,
  DEFAULT_PASSWORD_LABEL,
  NOT_CONFIGURED_MSG,
  NOT_FOUND_MSG,
  PASSWORD_DISABLED_MSG,
  PASSWORD_EXPIRE_REJECTED_MSG,
  PASSWORD_NOT_PROVISIONED_MSG,
  PASSWORD_REVOKE_DENIED_MSG,
  aliasProblem,
  domainOf,
  isEnabled,
  jsonId,
  keyMessage,
  mailboxPassword,
  normalizeForm,
  orDefaultLabel,
  parseBackendTime,
  parseQueryId,
  parseSnowflake,
  passwordIssueProblem,
} from './contract.ts'

const PROVISIONED = { provisioned: true, status: 'enabled' }
const ALIAS_ON = { provisioned: true, primaryEmail: 'a@x.com' }

test('路由参数：后端 paramID 拒绝的，这里也拒绝（演成 404 会让 mock 多吐一种后端不会给的状态码）', () => {
  assert.equal(parseSnowflake('1880000000000000001'), '1880000000000000001')
  assert.equal(parseSnowflake(' 1880000000000000001 '), '1880000000000000001')
  assert.equal(parseSnowflake('007'), '7')
  assert.equal(parseSnowflake(''), null)
  assert.equal(parseSnowflake('0'), null) // idgen.Parse 成功但 paramID 见 0 即 400
  assert.equal(parseSnowflake('abc'), null)
  assert.equal(parseSnowflake('1.5'), null)
  assert.equal(parseSnowflake('99999999999999999999'), null) // int64 溢出
  assert.equal(parseSnowflake('-5'), '-5') // 负数 ParseInt 收，查不到才是 404
})

test('查询参数与批量 ids 只走 idgen.Parse：0 与负数合法（mock 不能比后端更严）', () => {
  assert.equal(parseQueryId('0'), '0') // ?userId=0 = 查没关联用户的那些行
  assert.equal(parseQueryId('-0'), '0')
  assert.equal(parseQueryId('007'), '7')
  assert.equal(parseQueryId(' 12 '), '12')
  assert.equal(parseQueryId('-5'), '-5')
  assert.equal(parseQueryId(''), null) // ParseInt("") 报错 → 400
  assert.equal(parseQueryId('abc'), null)
  assert.equal(parseQueryId('9223372036854775807'), '9223372036854775807')
  assert.equal(parseQueryId('9223372036854775808'), null)
})

test('状态口径与 model.go isEnabled 一致：留空/active/1/true/正常 都算启用', () => {
  for (const s of ['', 'enabled', 'ENABLED ', 'active', '1', 'true', '正常']) assert.equal(isEnabled(s), true, s)
  for (const s of ['disabled', 'DISABLED', '0', 'false', '已停用', 'x']) assert.equal(isEnabled(s), false, s)
})

test('lastSyncAt 只认 util.go 的六种布局；日历上不存在的日期不算合法', () => {
  for (const v of [
    '2025-03-01T10:00:00.000Z',
    '2025-03-01T10:00:00Z',
    '2025-03-01T10:00:00+08:00',
    '2025-03-01T10:00:00',
    '2025-03-01 10:00:00',
    '2025-03-01T10:00',
    '2025-03-01 10:00',
    '2025-03-01',
    null,
    undefined,
    '',
  ]) {
    assert.equal(parseBackendTime(v), true, JSON.stringify(v))
  }
  for (const v of ['2025-13-01', '2025-02-30', '2025-03-01T25:00', 'Mar 1 2025', '2025-03-01 10:00:00Z', 1740000000]) {
    assert.equal(parseBackendTime(v), false, JSON.stringify(v))
  }
})

test('domainOf 与 model.go 同形：恰好一个 @ 且左右非空', () => {
  assert.equal(domainOf('ALICE@mail.example.com'), 'mail.example.com')
  for (const bad of ['alice', '@mail.example.com', 'alice@', 'a@b@c.com', '']) assert.equal(domainOf(bad), '', bad)
})

test('表单：后端 binding/service 会拒的输入，mock 也必须拒（以前是照单全收）', () => {
  assert.deepEqual(normalizeForm({ email: 'BOB@Mail.Example.com ', displayName: '  Bob  ', quotaMb: 2048, status: 'enabled', userId: '' }), {
    form: { email: 'bob@mail.example.com', userId: '0', displayName: 'Bob', quotaMb: 2048, status: 'enabled', lastSyncAt: null },
  })
  assert.equal(normalizeForm({ email: '' }).code, 400)
  assert.equal(normalizeForm({ email: 'bob' }).msg, 'email 必须形如 local@domain')
  assert.equal(normalizeForm(undefined).code, 400)
  assert.equal(normalizeForm({ email: 'bob@x.com', quotaMb: 1.5 }).code, 400) // Go 的 int 不接受小数
  assert.equal(normalizeForm({ email: 'bob@x.com', quotaMb: '1024' }).code, 400) // 也不接受字符串
  assert.equal(normalizeForm({ email: 'bob@x.com', userId: 'abc' }).code, 400)
  assert.equal(normalizeForm({ email: 'bob@x.com', lastSyncAt: '昨天' }).msg, 'invalid lastSyncAt')
  assert.equal(normalizeForm({ email: 'x'.repeat(250) + '@y.com' }).code, 400) // max=255
})

test('userId 的 JSON 口径照 idgen.UnmarshalJSON：空与 null 都是 0，其余非数字一律 400', () => {
  assert.deepEqual(jsonId(''), { ok: true, value: '0' })
  assert.deepEqual(jsonId(null), { ok: true, value: '0' })
  assert.deepEqual(jsonId(12), { ok: true, value: '12' })
  assert.deepEqual(jsonId('12'), { ok: true, value: '12' })
  assert.equal(jsonId('abc').ok, false)
  assert.equal(jsonId(true).ok, false)
  assert.equal(jsonId(1.5).ok, false)
})

test('别名判定顺序照 alias.go：binding → 形状 → 是否开通 → 与主地址相同 → 同域', () => {
  assert.equal(aliasProblem('  ', { provisioned: false, primaryEmail: 'a@x.com' }).msg, '别名不能为空')
  // binding:"max=255" 在 normalizeAlias 之前，所以超长只会回通用的 400，而不是那句「别名过长」
  assert.deepEqual(aliasProblem('a'.repeat(250) + '@x.com', ALIAS_ON), { code: 400, msg: BAD_REQUEST_MSG })
  assert.equal(aliasProblem('ops', ALIAS_ON).msg, '别名必须是完整邮箱地址')
  assert.equal(aliasProblem('ops@x.com', { provisioned: false, primaryEmail: 'a@x.com' }).msg, '账号尚未开通，无法添加别名')
  assert.equal(aliasProblem('A@x.com', ALIAS_ON).msg, '别名与主地址相同')
  assert.equal(aliasProblem('ops@other.com', ALIAS_ON).msg, '别名必须与邮箱同域')
  assert.deepEqual(aliasProblem(' OPS@X.com ', ALIAS_ON), { code: 0, msg: '', alias: 'ops@x.com' })
})

test('社区版硬事实：expireDays>0 一律 409，超过 3650 连 binding 都过不去', () => {
  assert.deepEqual(passwordIssueProblem({ label: 'x', expireDays: 7 }, PROVISIONED), {
    code: 409,
    msg: PASSWORD_EXPIRE_REJECTED_MSG,
  })
  assert.equal(passwordIssueProblem({ expireDays: 3651 }, PROVISIONED)?.code, 400)
  assert.equal(passwordIssueProblem({ expireDays: -1 }, PROVISIONED)?.code, 400)
  assert.equal(passwordIssueProblem({ expireDays: '7' }, PROVISIONED)?.code, 400) // Go 不做字符串转 int
  assert.equal(passwordIssueProblem({ label: 'x'.repeat(256) }, PROVISIONED)?.code, 400)
  assert.equal(passwordIssueProblem({ expireDays: 0 }, PROVISIONED), null)
})

test('拒绝的先后顺序也钉住：binding 最先，两道网关在 expireDays 之前', () => {
  // contract.ts 的注释承诺「顺序与后端一致」，但只有各自单判的用例守不住这句话——
  // 换序变异（把 expireDays 抢在未开通之前）原本能全绿，就是这条补上去的理由。
  // 顺序错不会崩，只会把「这邮箱压根没开通」说成「社区版不支持过期」：
  // 一句听着合理、却把管理员引向完全错误方向的解释，所以必须钉。
  assert.deepEqual(passwordIssueProblem({ expireDays: 7 }, { provisioned: false, status: 'enabled' }), {
    code: 409,
    msg: PASSWORD_NOT_PROVISIONED_MSG,
  })
  assert.deepEqual(passwordIssueProblem({ expireDays: 7 }, { provisioned: true, status: 'disabled' }), {
    code: 409,
    msg: PASSWORD_DISABLED_MSG,
  })
  // 但参数本身不合法时仍该先报 400，不该谈业务状态（与 Go 的 binding 先跑一致）
  assert.equal(passwordIssueProblem({ expireDays: 99999 }, { provisioned: false, status: 'disabled' })?.code, 400)
  assert.equal(passwordIssueProblem({ expireDays: 99999 }, { provisioned: false, status: 'disabled' })?.msg, BAD_REQUEST_MSG)
})

test('口令轮换的前置拒绝：未开通 / 已停用各回各的那句 409', () => {
  assert.deepEqual(passwordIssueProblem({}, { provisioned: false, status: 'enabled' }), {
    code: 409,
    msg: '邮箱尚未开通，无法重置口令',
  })
  assert.deepEqual(passwordIssueProblem({}, { provisioned: true, status: 'disabled' }), {
    code: 409,
    msg: '邮箱已停用，先启用再重置口令',
  })
})

test('口令明文形状与 generateMailPassword 一致：22 位 base64url，不是 xxxx-xxxx', () => {
  const p = mailboxPassword()
  assert.equal(p.length, 22)
  assert.match(p, /^[A-Za-z0-9_-]{22}$/)
  // 注入固定的随机源也要覆盖到整个字符集：界面会把它写进客户端配置，字符集不能靠运气
  // 字符集两端都要取到：界面会把它原样写进客户端配置文件
  assert.equal(mailboxPassword(() => 0), 'A'.repeat(22))
  assert.equal(mailboxPassword(() => 0.9999), '_'.repeat(22))
})

test('label 留空时后端用 DefaultPasswordLabel，orDefault 还会先 TrimSpace', () => {
  assert.equal(orDefaultLabel('   '), DEFAULT_PASSWORD_LABEL)
  assert.equal(orDefaultLabel(null), DEFAULT_PASSWORD_LABEL)
  assert.equal(orDefaultLabel(' 2026-10 轮换 '), '2026-10 轮换')
})

test('两份 locale 的键必须一模一样多（只加中文 = 英文用户看到 key 本身）', () => {
  const flat = (v: unknown, prefix = ''): string[] => {
    if (v && typeof v === 'object') {
      return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => flat(x, prefix ? `${prefix}.${k}` : k))
    }
    return [prefix]
  }
  const read = (lang: string) => {
    const file = new URL(`./locales/${lang}.json`, import.meta.url)
    assert.ok(existsSync(file), `缺少 ${lang}.json`)
    return flat(JSON.parse(readFileSync(file, 'utf8'))).sort()
  }
  const zh = read('zh-CN')
  const en = read('en-US')
  assert.deepEqual(en, zh)
  for (const key of zh) {
    assert.ok(!key.endsWith('.'), `键名异常：${key}`)
    assert.ok(key.startsWith('mailaccount.'), `页面 locale 只能放自己的命名空间：${key}`)
  }
})

test('镜像的文案就是后端源码里的文案：改后端必须同步改这里', () => {
  const goFile = new URL('../../../../internal/modules/mailaccount/password.go', import.meta.url)
  assert.ok(existsSync(goFile), `读不到后端源码：${goFile.pathname}`)
  const src = readFileSync(goFile, 'utf8')
  // expireDays 那句在 Go 里是两段拼接的字面量，所以按两段核，再确认镜像把它们接成了同一句
  const expireHead = '邮件服务不会强制执行口令过期时间（实测设为已过期仍能登录），因此不支持按天数过期；'
  const expireTail = '要停止访问请重置口令或停用该邮箱'
  assert.equal(PASSWORD_EXPIRE_REJECTED_MSG, expireHead + expireTail)
  for (const text of [
    PASSWORD_REVOKE_DENIED_MSG,
    expireHead,
    expireTail,
    '邮箱尚未开通，无法重置口令',
    '邮箱已停用，先启用再重置口令',
  ]) {
    assert.ok(src.includes(text), `后端源码里已经没有这句话了，mock 的文案在演童话：${text}`)
  }
  const gw = readFileSync(new URL('../../../../internal/modules/mailaccount/gateway.go', import.meta.url), 'utf8')
  assert.ok(gw.includes('NEXADMIN_MAIL_ADMIN_USER'), 'NotConfiguredMsg 的口径变了，镜像要跟着改')
  assert.ok(NOT_CONFIGURED_MSG.includes('NEXADMIN_MAIL_URL') && NOT_CONFIGURED_MSG.includes('NEXADMIN_MAIL_ADMIN_KEY'))
  // 后端对没带 WithMsg 的错误按 Accept-Language 本地化（core/response/errors.go message()），
  // 文案原文来自 core/i18n/locales/*.yaml，mock 不能自己编一句。
  const zhYaml = readFileSync(new URL('../../../../core/i18n/locales/zh-CN.yaml', import.meta.url), 'utf8')
  const enYaml = readFileSync(new URL('../../../../core/i18n/locales/en-US.yaml', import.meta.url), 'utf8')
  assert.ok(zhYaml.includes(`bad_request: ${BAD_REQUEST_MSG}`), 'error.bad_request 的中文原文变了')
  assert.ok(enYaml.includes('bad_request: Invalid request parameters'), 'error.bad_request 的英文原文变了')
  assert.equal(keyMessage('error.bad_request', 'en-US'), 'Invalid request parameters')
  assert.equal(keyMessage('error.not_found', 'zh-CN'), NOT_FOUND_MSG)
  assert.equal(keyMessage('error.not_found', undefined), NOT_FOUND_MSG)
})
