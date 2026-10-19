/**
 * mailaccount/contract.ts 的自检：mock 与页面用的判定必须与 Go 后端逐条对上。
 * 运行：cd web && node --test src/pages/mailaccount/
 *
 * 这些用例盯的是「mock 比后端宽容」那一类缺陷：后端会 400/409 拒绝的输入，
 * 这里必须同样拒绝；后端不认的参数，前端判定也不能替它兜下来。
 *
 * 后端已经把拒绝原因换成了 i18n key（WithMsg 全删，文案住在 config/locales/*.yaml 的 error: 段），
 * 所以这里的断言一律比 **key 与状态码**，不再比中文句子：改一个字不该让用例变红，
 * 但「后端换了 key / 加了新拒绝 / 只补了中文没补英文」必须让它变红（见文末的 parity 闸）。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import {
  ALIAS_TAKEN_PROBLEM,
  BAD_REQUEST_PROBLEM,
  DEFAULT_PASSWORD_LABEL,
  GATEWAY_MISSING_PROBLEM,
  KEY_MESSAGES,
  NOT_CONFIGURED_PROBLEM,
  NOT_FOUND_PROBLEM,
  PROVISION_NO_DOMAIN_PROBLEM,
  REVOKE_DENIED_PROBLEM,
  aliasProblem,
  domainInvalidCheckProblem,
  domainOf,
  formatMessage,
  isEnabled,
  jsonId,
  keyMessage,
  mailboxPassword,
  mirroredKeys,
  normalizeForm,
  orDefaultLabel,
  parseBackendTime,
  parseQueryId,
  parseSnowflake,
  passwordIssueProblem,
  upstreamProblem,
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
  assert.equal(normalizeForm({ email: 'bob' }).key, 'error.email_format') // service.go:144
  assert.equal(normalizeForm(undefined).code, 400)
  assert.equal(normalizeForm({ email: 'bob@x.com', quotaMb: 1.5 }).code, 400) // Go 的 int 不接受小数
  assert.equal(normalizeForm({ email: 'bob@x.com', quotaMb: '1024' }).code, 400) // 也不接受字符串
  assert.equal(normalizeForm({ email: 'bob@x.com', userId: 'abc' }).code, 400)
  assert.equal(normalizeForm({ email: 'bob@x.com', lastSyncAt: '昨天' }).key, 'error.last_sync_bad') // service.go:75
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
  assert.equal(aliasProblem('  ', { provisioned: false, primaryEmail: 'a@x.com' }).key, 'error.alias_empty')
  // binding:"max=255" 在 normalizeAlias 之前，所以超长只会回通用的 400（error.bad_request），而不是 error.alias_too_long
  assert.deepEqual(aliasProblem('a'.repeat(250) + '@x.com', ALIAS_ON), { code: 400, key: 'error.bad_request' })
  assert.equal(aliasProblem('ops', ALIAS_ON).key, 'error.alias_not_email')
  assert.equal(aliasProblem('ops@x.com', { provisioned: false, primaryEmail: 'a@x.com' }).key, 'error.alias_add_unprovisioned')
  assert.equal(aliasProblem('A@x.com', ALIAS_ON).key, 'error.alias_same_as_primary')
  assert.equal(aliasProblem('ops@other.com', ALIAS_ON).key, 'error.alias_same_domain')
  assert.deepEqual(aliasProblem(' OPS@X.com ', ALIAS_ON), { code: 0, key: '', alias: 'ops@x.com' })
  // 重复那条落在调用点：(tenant_id, alias) 唯一 → 409
  assert.deepEqual(ALIAS_TAKEN_PROBLEM, { code: 409, key: 'error.alias_taken' })
})

test('社区版硬事实：expireDays>0 一律 409，超过 3650 连 binding 都过不去', () => {
  assert.deepEqual(passwordIssueProblem({ label: 'x', expireDays: 7 }, PROVISIONED), {
    code: 409,
    key: 'error.expire_days_unsupported',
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
    key: 'error.password_unprovisioned',
  })
  assert.deepEqual(passwordIssueProblem({ expireDays: 7 }, { provisioned: true, status: 'disabled' }), {
    code: 409,
    key: 'error.password_disabled',
  })
  // 但参数本身不合法时仍该先报 400，不该谈业务状态（与 Go 的 binding 先跑一致）
  assert.equal(passwordIssueProblem({ expireDays: 99999 }, { provisioned: false, status: 'disabled' })?.code, 400)
  assert.deepEqual(passwordIssueProblem({ expireDays: 99999 }, { provisioned: false, status: 'disabled' }), BAD_REQUEST_PROBLEM)
})

test('口令轮换的前置拒绝：未开通 / 已停用各回各的那句 409', () => {
  assert.deepEqual(passwordIssueProblem({}, { provisioned: false, status: 'enabled' }), {
    code: 409,
    key: 'error.password_unprovisioned',
  })
  assert.deepEqual(passwordIssueProblem({}, { provisioned: true, status: 'disabled' }), {
    code: 409,
    key: 'error.password_disabled',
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

// ---------------------------------------------------------------------------
// 出口层：同一条拒绝按请求语言给后端会回的那句话（mock 用它，不再自己写死中文）
// ---------------------------------------------------------------------------

test('出口按 Accept-Language 取文案：en 走英文、其它走中文、查不到的 key 原样回（与后端 i18n.T 同口径）', () => {
  assert.equal(keyMessage('error.alias_taken', 'en-US'), KEY_MESSAGES['error.alias_taken'].en)
  assert.equal(keyMessage('error.alias_taken', 'zh-CN'), KEY_MESSAGES['error.alias_taken'].zh)
  assert.equal(keyMessage('error.alias_taken', undefined), KEY_MESSAGES['error.alias_taken'].zh)
  assert.equal(keyMessage('error.alias_taken', ''), KEY_MESSAGES['error.alias_taken'].zh)
  assert.equal(keyMessage('error.nope', 'en-US'), 'error.nope') // 后端查不到 key 时回的就是 key 本身
  assert.equal(formatMessage('error.bad_request', 'en'), 'Invalid request parameters')
  // 带 %s 的两条：占位符保留在字典里，出口按位置填（框架是 fmt.Sprintf，不是 {{var}}）。
  // 期望值一律从镜像表算出来，用例里不再抄一遍后端那句话（改一个字就红的断言守不住文案，只守住「填没填」）。
  assert.equal(upstreamProblem('Put User/set credentials：上游无响应').key, 'error.upstream_failed')
  assert.equal(
    formatMessage('error.upstream_failed', 'en-US', ['404 from upstream']),
    KEY_MESSAGES['error.upstream_failed'].en.replace('%s', '404 from upstream'),
  )
  assert.equal(
    formatMessage('error.upstream_failed', 'zh-CN', ['上游 500']),
    KEY_MESSAGES['error.upstream_failed'].zh.replace('%s', '上游 500'),
  )
  assert.equal(domainInvalidCheckProblem('dnscheck: 域名为空').code, 400)
  assert.equal(
    formatMessage('error.domain_invalid_check', 'en', ['dnscheck: 域名为空']),
    KEY_MESSAGES['error.domain_invalid_check'].en.replace('%s', 'dnscheck: 域名为空'),
  )
  // 没有 args 时 %s 原样留着：宁可见也不骗人
  assert.match(formatMessage('error.upstream_failed', 'zh-CN'), /%s$/)
  assert.deepEqual(NOT_FOUND_PROBLEM, { code: 404, key: 'error.not_found' })
  assert.deepEqual(NOT_CONFIGURED_PROBLEM, { code: 503, key: 'error.mail_not_configured' })
  assert.deepEqual(GATEWAY_MISSING_PROBLEM, { code: 503, key: 'error.gateway_missing' })
  assert.deepEqual(REVOKE_DENIED_PROBLEM, { code: 409, key: 'error.second_password_unsupported' })
  assert.deepEqual(PROVISION_NO_DOMAIN_PROBLEM, { code: 400, key: 'error.provision_domain_missing' })
})

// ---------------------------------------------------------------------------
// parity 闸：字典（唯一权威）↔ 后端用到的 key ↔ 前端镜像表，三方当场对齐
//
// 为什么必须有它：这一片文案原来在 Go 里是硬码中文，改成本地化 key 之后，
// 「同一种失败只有一句话」这件事由 config/locales/*.yaml 单一持有；
// 手抄一份 key 清单当闸 = 第二份拷贝，少抄一项就变成假闸（本项目今天已经红过一次）。
// 所以下面的清单三份都是当场取的：YAML 自己解析、后端源码自己扫、镜像表从 contract 导。
// ---------------------------------------------------------------------------

/**
 * 只取顶层 `error:` 段的扁平键值（key → 原文）。
 * 值里带冒号、带 %s、带单引号，注释里也有冒号——所以不能「整行按冒号切」。
 * 正例：裸值 key；反例：单引号包着、内含冒号的 key（引号必须剥掉，冒号不能当分隔符）。
 */
function parseErrorSection(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  let inError = false
  for (const line of text.split(/\r?\n/)) {
    if (!inError) {
      if (/^error:\s*(#.*)?$/.test(line)) inError = true
      continue
    }
    if (line.trim() === '') continue
    if (!/^[ \t]/.test(line)) break // 回到顶格 = error: 段结束
    if (/^ {2}#/.test(line)) continue // 段内注释
    const m = /^ {2}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2]
    const q = v[0]
    if ((q === "'" || q === '"') && v.length >= 2 && v.endsWith(q)) {
      v = v.slice(1, -1)
      if (q === "'") v = v.split("''").join("'") // YAML 单引号里 '' 才是一个 '
    } else {
      v = v.replace(/\s+#.*$/, '').replace(/\s+$/, '') // 裸值的行尾注释
    }
    out[m[1]] = v
  }
  return out
}

test('解析 YAML error: 段：裸值与带引号含冒号的值都取对，注释、别段、行尾注释不混进来', () => {
  const sample = [
    'other:',
    '  before: 不该被看见',
    'error:',
    '  # 整行注释：不该成为 key',
    '  plain: 一个正常值',
    "  quoted: '含冒号：与 %s 的单引号值'",
    '  trailing: 值在这里 #后面的注释要被剥掉',
    '  double: "双引号里的 : 冒号"',
    'auth:',
    '  after: 段结束后不再收',
  ].join('\n')
  assert.deepEqual(parseErrorSection(sample), {
    plain: '一个正常值',
    quoted: '含冒号：与 %s 的单引号值',
    trailing: '值在这里',
    double: '双引号里的 : 冒号',
  })

  const zh = parseErrorSection(readFileSync(new URL('../../../../config/locales/zh-CN.yaml', import.meta.url), 'utf8'))
  const en = parseErrorSection(readFileSync(new URL('../../../../config/locales/en-US.yaml', import.meta.url), 'utf8'))
  // 正例：一条普通 key（裸值、中英都无引号）——解析结果必须与镜像表逐字相同。
  // 「镜像表 = 字典」这句话由下面的 parity 闸判，这里判的是解析器有没有把裸值读歪。
  assert.equal(zh.email_format, KEY_MESSAGES['error.email_format'].zh)
  assert.equal(en.email_format, KEY_MESSAGES['error.email_format'].en)
  // 反例：值带单引号又内含冒号——按冒号切会切碎、不剥引号会留下引号
  assert.ok(en.mail_not_configured.startsWith('Mail service is not configured: set NEXADMIN_MAIL_URL'))
  assert.ok(!en.mail_not_configured.includes("'"))
  assert.ok(zh.mail_not_configured.includes('NEXADMIN_MAIL_ADMIN_KEY'))
  // 段边界与注释：auth/provider 那些 key 绝不能混进 error 段
  assert.ok(!('provider' in zh) && !('invalid_credentials' in zh))
  for (const k of Object.keys(zh)) assert.ok(!k.includes('#') && !k.includes(' '), `key 名解析跑偏：${k}`)
})

/** 去掉 Go 的注释：注释里的 `WithMsg("…")` 与 "error.xxx" 不是后端真的在用它。 */
function stripGoComments(src: string): string {
  let out = ''
  let st: 'code' | 'line' | 'block' | 'str' | 'raw' | 'char' = 'code'
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const n = src[i + 1]
    if (st === 'code') {
      if (c === '/' && n === '/') {
        st = 'line'
        i++
        continue
      }
      if (c === '/' && n === '*') {
        st = 'block'
        i++
        continue
      }
      if (c === '"') st = 'str'
      else if (c === '`') st = 'raw'
      else if (c === "'") st = 'char'
      out += c
      continue
    }
    if (st === 'line') {
      if (c === '\n') {
        st = 'code'
        out += c
      }
      continue
    }
    if (st === 'block') {
      if (c === '*' && n === '/') {
        st = 'code'
        i++
      } else if (c === '\n') out += c
      continue
    }
    if (c === '\\') {
      out += c + (n ?? '')
      i++
      continue
    }
    if ((st === 'str' && c === '"') || (st === 'raw' && c === '`') || (st === 'char' && c === "'")) st = 'code'
    out += c
  }
  return out
}

const unquoteGo = (s: string) => s.replace(/\\("|'|\\|n|t)/g, (_m, g) => (g === 'n' ? '\n' : g === 't' ? '\t' : g))

/** 取某个调用括号内的实参文本（openIdx 指向 '('）。 */
function callArgs(src: string, openIdx: number): string {
  let depth = 0
  let inStr: string | null = null
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === inStr) inStr = null
      continue
    }
    if (c === '"' || c === '`') inStr = c
    else if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return src.slice(openIdx + 1, i)
    }
  }
  return src.slice(openIdx + 1)
}

/** 后端两个邮箱模块（这两张后台页的唯一权威）的非测试 Go 源码。 */
function readMailGo(): Array<{ name: string; src: string }> {
  const dirs = ['../../../../internal/modules/mailaccount/', '../../../../internal/modules/maildomain/']
  const files: Array<{ name: string; src: string }> = []
  for (const dir of dirs) {
    const base = new URL(dir, import.meta.url)
    assert.ok(existsSync(base), `读不到后端目录：${dir}`)
    for (const f of readdirSync(base).filter((x) => x.endsWith('.go') && !x.endsWith('_test.go')).sort()) {
      files.push({ name: dir + f, src: stripGoComments(readFileSync(new URL(f, base), 'utf8')) })
    }
  }
  assert.ok(files.length >= 6, `后端源码目录读出来只有 ${files.length} 个文件，闸要失效了`)
  return files
}

const GO = readMailGo()
const GO_ALL = GO.map((f) => f.src).join('\n')
const pct = (s: string) => (s.match(/%s/g) ?? []).length
const noPct = (s: string) => s.split('%s').join('')

/** 后端源码里出现的 "error.xxx" key（扫出来的，不是手抄的）。 */
function goKeysOf(src: string): string[] {
  return [...src.matchAll(/"(error\.[a-z0-9_]+)"/g)].map((m) => m[1])
}

/** 后端仍然硬码在 WithMsg/badReq 里的中文拒绝文本（同一段字面量拼接后算一句）。 */
function goHardcodedRefusals(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(/\b(WithMsg|badReq)\s*\(/g)) {
    const args = callArgs(src, m.index + m[0].length - 1)
    const lits = [...args.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => unquoteGo(x[1]))
    if (lits.length === 0) continue // 纯变量（msg / detail / err.Error()）：没有可核对的静态文本
    const text = lits.join('')
    if (!/[\u3400-\u9fff]/.test(text)) continue // key 或 ASCII，不是硬码中文
    out.push(text)
  }
  return out
}

/** `const NAME = "…" + "…"` 的字面量取值（gateway.go 的 NotConfiguredMsg 这类）。 */
function goConstText(name: string): string | null {
  const at = GO_ALL.indexOf(`const ${name} =`)
  if (at < 0) return null
  const tail = GO_ALL.slice(at).split('\n\n')[0]
  const lits = [...tail.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => unquoteGo(x[1]))
  return lits.length === 0 ? null : lits.join('')
}

test('parity 闸：后端字典 ↔ 后端用到的 key ↔ 前端镜像表 三方必须一致（三份清单各取各的）', () => {
  const dictZh = parseErrorSection(readFileSync(new URL('../../../../config/locales/zh-CN.yaml', import.meta.url), 'utf8'))
  const dictEn = parseErrorSection(readFileSync(new URL('../../../../config/locales/en-US.yaml', import.meta.url), 'utf8'))
  const fwZh = parseErrorSection(readFileSync(new URL('../../../../core/i18n/locales/zh-CN.yaml', import.meta.url), 'utf8'))
  const fwEn = parseErrorSection(readFileSync(new URL('../../../../core/i18n/locales/en-US.yaml', import.meta.url), 'utf8'))
  const mirror = KEY_MESSAGES
  const mirrorKeys = mirroredKeys()

  // 1) 两份业务字典自己先要对上：只加中文 = 英文会话看到 key 本身。
  assert.deepEqual(Object.keys(dictEn).sort(), Object.keys(dictZh).sort(), 'zh-CN 与 en-US 的 error: 段键集不一样多')
  for (const k of Object.keys(dictZh)) {
    assert.ok(String(dictZh[k]).trim() !== '' && String(dictEn[k]).trim() !== '', `error.${k} 有空值`)
    assert.equal(pct(dictEn[k]), pct(dictZh[k]), `error.${k} 的 %s 个数中英不一致：zh=${pct(dictZh[k])} en=${pct(dictEn[k])}`)
  }
  assert.deepEqual(Object.keys(fwEn).sort(), Object.keys(fwZh).sort(), '框架两份字典的 error: 段键集不一样多')

  // 2) 镜像表每一条：key 必须在某一份字典里存在，且中英文本逐字等于字典原文。
  const bizNames = new Set(Object.keys(dictZh))
  for (const key of mirrorKeys) {
    const name = key.replace(/^error\./, '')
    const inFw = name in fwZh
    assert.ok(inFw || bizNames.has(name), `镜像表里有一条后端字典没有的 key：${key}（后端不会翻译它）`)
    const src = inFw ? { zh: fwZh[name], en: fwEn[name] } : { zh: dictZh[name], en: dictEn[name] }
    assert.equal(mirror[key].zh, src.zh, `${key} 的中文与${inFw ? '框架' : '业务'}字典不一致`)
    assert.equal(mirror[key].en, src.en, `${key} 的英文与${inFw ? '框架' : '业务'}字典不一致`)
    assert.equal(pct(mirror[key].en), pct(mirror[key].zh), `${key} 镜像里中英的 %s 个数不一致`)
  }

  // 3) 后端两个邮箱模块用到的业务 key，一个不许漏出镜像表（漏了 = mock 演不出那句拒绝）。
  const goUsed = new Set(GO.flatMap((f) => goKeysOf(f.src)))
  for (const key of goUsed) {
    const name = key.replace(/^error\./, '')
    if (!bizNames.has(name)) continue // 框架通用 key（bad_request / not_found…）不要求专属镜像
    assert.ok(mirrorKeys.includes(key), `后端 ${key} 在前端镜像表里没有对应条目`)
  }

  // 4) 反过来：镜像表里每条业务 key 都得被后端「认账」——要么源码在用这个 key，
  //    要么后端仍在硬码这句中文（迁移进行中的正常状态）。两边都不沾就是镜像在演童话。
  const hard = GO.flatMap((f) => goHardcodedRefusals(f.src))
  for (const key of mirrorKeys) {
    const name = key.replace(/^error\./, '')
    if (!(name in dictZh)) continue // 框架通用 key：由第 2 步与后端通用用法守着
    const known = goUsed.has(key) || hard.includes(noPct(mirror[key].zh))
    assert.ok(known, `后端既不引用 ${key}，也没有这句中文文本，镜像表里的这条已经没有对象：${mirror[key].zh}`)
  }

  // 5) 后端还在硬码的中文拒绝，必须正好是镜像表里的某一句（防止新的 WithMsg 又溜进来）。
  for (const text of hard) {
    assert.ok(
      mirrorKeys.some((k) => noPct(mirror[k].zh) === text),
      `后端硬码了一句镜像表没有的中文拒绝：${text}`,
    )
  }

  // 6) 部署级提示的原文：Go 的 NotConfiguredMsg 常量与字典必须同句（它同时进日志与 503）。
  const notConfigured = goConstText('NotConfiguredMsg')
  if (notConfigured !== null) {
    assert.equal(dictZh.mail_not_configured, notConfigured, 'gateway.go 的 NotConfiguredMsg 与字典 mail_not_configured 已经分家')
  }
})

test('镜像表不能凭空少/多 key：业务 key 集合与后端用到的集合互查（把「手抄清单」逼成两边现取）', () => {
  const dictZh = parseErrorSection(readFileSync(new URL('../../../../config/locales/zh-CN.yaml', import.meta.url), 'utf8'))
  const fwZh = parseErrorSection(readFileSync(new URL('../../../../core/i18n/locales/zh-CN.yaml', import.meta.url), 'utf8'))
  const mirrorBiz = mirroredKeys()
    .map((k) => k.replace(/^error\./, ''))
    .filter((name) => !(name in fwZh))
    .sort()
  const goBiz = [...new Set(GO.flatMap((f) => goKeysOf(f.src)))]
    .map((k) => k.replace(/^error\./, ''))
    .filter((name) => name in dictZh)
    .sort()
  // 迁移完成后这两份必须完全相等；后端把某条换回硬码中文时，靠上一条闸的第 4/5 步兜住。
  const missing = goBiz.filter((n) => !mirrorBiz.includes(n))
  const extra = mirrorBiz.filter((n) => !goBiz.includes(n) && !GO.flatMap((f) => goHardcodedRefusals(f.src)).includes(noPct(KEY_MESSAGES[`error.${n}`].zh)))
  assert.deepEqual(missing, [], `后端在用、镜像表却没跟上的 key：${missing.join(', ')}`)
  assert.deepEqual(extra, [], `镜像表里凭空多出来的 key（后端既没引用也没这句中文）：${extra.join(', ')}`)
})

test('页面与 mock 里出现的 error.* 字面量必须是镜像表里的 key（少一个字母也会当场红）', () => {
  const known = new Set(mirroredKeys())
  const dirs = ['./', '../maildomain/']
  let seen = 0
  for (const dir of dirs) {
    const base = new URL(dir, import.meta.url)
    for (const f of readdirSync(base).filter((x) => /\.(ts|tsx)$/.test(x) && !x.endsWith('.test.ts'))) {
      const src = readFileSync(new URL(f, base), 'utf8')
      for (const m of src.matchAll(/'(error\.[a-z0-9_]+)'/g)) {
        seen += 1
        assert.ok(known.has(m[1]), `${f} 里引用了镜像表没有的 key：${m[1]}`)
      }
    }
  }
  assert.ok(seen > 0, '一个 error.* 字面量都没扫到，说明这条闸已经空转')
})
