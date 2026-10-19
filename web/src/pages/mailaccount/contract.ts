/**
 * mailaccount 后台的「后端镜像」纯函数。
 *
 * 存在理由：mock 是这份契约的第二份实现，它必须逐条对上 Go 那边，
 * 而不是自己演一套后端不认的规则（webmail 那批「mock 全绿、接真机就坏」就是这么来的）。
 * 每条上方都标了对应的后端位置；后端改了规则这里就要改。
 * 拒绝一律以 { code, key } 的形式给出（见下方 KEY_MESSAGES 的说明），用例比的是 key 而不是句子。
 * 运行用例：cd web && node --test src/pages/mailaccount/
 */

/**
 * 后端拒绝的**唯一镜像**：每条拒绝只剩 key，文本按请求语言现取。
 *
 * 为什么不再是中文常量：后端原来把拒绝原因硬码成中文（response.Conflict("error.conflict")
 * .WithMsg("…")），英文会话的管理员看到的是一句中文。现在每条拒绝一个 i18n key，
 * 文案住在 config/locales/{zh-CN,en-US}.yaml 的 error: 段；WithMsg 已废弃，
 * response.Error 在没有 Msg 时直接回 key 本身（core/response/errors.go）。
 * 于是 mock 要演的不再是「某句中文」，而是「同一个 key + 同一个状态码 + 同一个先后顺序」，
 * 文本由 keyMessage 按 Accept-Language 现取——与后端 i18n.T 同口径（非 en 走默认语言，查不到 key 就回 key）。
 *
 * 这张表与两份 YAML、后端源码是否对得上，由 contract.test.ts 的 parity 闸当场核对；
 * 清单只从 YAML 与镜像表两边各取一次，测试里没有第三份手抄名单。
 */
export const KEY_MESSAGES: Record<string, { zh: string; en: string }> = {
  // 框架通用两条：原文来自 core/i18n/locales/{zh-CN,en-US}.yaml（框架区，只读）。
  'error.bad_request': { zh: '请求参数不正确', en: 'Invalid request parameters' },
  'error.not_found': { zh: '资源不存在', en: 'Resource not found' },
  // 邮箱两个模块（internal/modules/mailaccount + maildomain）的专属拒绝，逐字照抄 config/locales。
  'error.alias_empty': { zh: '别名不能为空', en: 'The alias cannot be empty' },
  'error.alias_too_long': { zh: '别名过长（最多 255 字符）', en: 'The alias is too long (max 255 characters)' },
  'error.alias_not_email': { zh: '别名必须是完整邮箱地址', en: 'The alias must be a complete email address' },
  'error.alias_add_unprovisioned': { zh: '账号尚未开通，无法添加别名', en: 'This account has no mailbox yet, so an alias cannot be added' },
  'error.alias_same_as_primary': { zh: '别名与主地址相同', en: 'The alias is the same as the primary address' },
  'error.alias_same_domain': { zh: '别名必须与邮箱同域', en: 'The alias must be in the same domain as the mailbox' },
  'error.alias_taken': { zh: '该别名已被占用', en: 'That alias is already taken' },
  'error.alias_sync_unprovisioned': { zh: '账号尚未开通，无法同步别名', en: 'This account has no mailbox yet, so aliases cannot be synced' },
  'error.mail_access_denied': { zh: '邮箱不存在、不属于当前用户或已停用', en: 'The mailbox does not exist, does not belong to this user, or is disabled' },
  'error.credential_unavailable': { zh: '无法取回该邮箱的当前口令，请重新开通或重置口令', en: 'The current password of this mailbox cannot be retrieved; provision or reset it first' },
  'error.gateway_missing': { zh: '邮件服务未接入：缺少 Stalwart 管理面客户端', en: 'Mail service is not wired up: the Stalwart management client is missing' },
  'error.mail_not_configured': { zh: '邮件服务未配置：请设置 NEXADMIN_MAIL_URL，并至少配一组管理面凭据（NEXADMIN_MAIL_ADMIN_KEY，或社区版可用的 NEXADMIN_MAIL_ADMIN_USER / NEXADMIN_MAIL_ADMIN_PASSWORD）', en: 'Mail service is not configured: set NEXADMIN_MAIL_URL and at least one management credential (NEXADMIN_MAIL_ADMIN_KEY, or the community-edition NEXADMIN_MAIL_ADMIN_USER / NEXADMIN_MAIL_ADMIN_PASSWORD)' },
  'error.upstream_failed': { zh: '邮件服务返回错误：%s', en: 'The mail service returned an error: %s' },
  'error.password_unprovisioned': { zh: '邮箱尚未开通，无法重置口令', en: 'This mailbox has no account provisioned yet, so its password cannot be reset' },
  'error.password_disabled': { zh: '邮箱已停用，先启用再重置口令', en: 'This mailbox is disabled; enable it before resetting its password' },
  'error.expire_days_unsupported': { zh: '邮件服务不会强制执行口令过期时间（实测设为已过期仍能登录），因此不支持按天数过期；要停止访问请重置口令或停用该邮箱', en: 'The mail server does not enforce password expiry (a password already set to expire still signs in, verified), so expiry by number of days is not supported; to cut access, reset the password or disable this mailbox' },
  'error.second_password_unsupported': { zh: '当前邮件服务每个邮箱只支持一把口令，无法单独吊销；要停止访问请重置口令或停用该邮箱', en: 'This mail server supports only one password per mailbox, so it cannot be revoked separately; to cut access, reset the password or disable the mailbox' },
  'error.sync_target_bad': { zh: '同步日志的 target 不是合法账号 ID', en: 'The sync log target is not a valid account ID' },
  'error.unavailable': { zh: '邮箱服务暂时不可用，请稍后再试', en: 'Mail service is temporarily unavailable, please try again later' },
  'error.already_provisioned': { zh: '该邮箱已开通；要更换口令请用「重置邮箱口令」', en: 'This mailbox is already provisioned; to change the password use "Reset mailbox password"' },
  'error.provision_domain_missing': { zh: 'email 缺少域名部分，无法开通', en: 'email has no domain part, so the mailbox cannot be provisioned' },
  'error.last_sync_bad': { zh: '同步时间格式不正确', en: 'The last sync time is malformed' },
  'error.email_format': { zh: 'email 必须形如 local@domain', en: 'email must look like local@domain' },
  'error.domain_invalid_check': { zh: '域名无效，无法体检：%s', en: 'The domain is invalid, so the health check cannot run: %s' },
}

/** 镜像表覆盖到的 key（parity 闸取这一份，与 YAML、后端源码另取的两份比对）。 */
export function mirroredKeys(): string[] {
  return Object.keys(KEY_MESSAGES)
}

/**
 * keyMessage 按 Accept-Language 取后端文案；非 en 一律走中文（与后端 fallback 行为一致）。
 * 表里没有的 key 原样返回——后端 i18n.T 查不到 key 时回的就是 key 本身，这里不粉饰。
 */
export function keyMessage(key: string, acceptLanguage: string | undefined): string {
  const entry = KEY_MESSAGES[key]
  if (!entry) return key
  return String(acceptLanguage ?? '').toLowerCase().startsWith('en') ? entry.en : entry.zh
}

/**
 * formatMessage 按请求语言取文案，再把 %s 依位置填上。
 * 框架的位置参数就是 fmt.Sprintf（core/i18n/i18n.go:97），不是 {{var}}，
 * 所以带 %s 的那两条（upstream_failed / domain_invalid_check）保留占位符在这里自己填。
 */
export function formatMessage(key: string, acceptLanguage: string | undefined, args: ReadonlyArray<string> = []): string {
  const text = keyMessage(key, acceptLanguage)
  if (args.length === 0) return text
  let i = 0
  return text.replace(/%s/g, () => (i < args.length ? args[i++] : '%s'))
}

/**
 * BackendProblem 是「后端此刻会回的那一次拒绝」：状态码 + i18n key（+ %s 的位置参数）。
 * 纯函数只回这个，文本留给出口——同一种失败在 mock 与真机上必须同一个 key、同一个状态码。
 */
export interface BackendProblem {
  code: number
  key: string
  args?: string[]
}

/** 通用两条：binding/类型失败与查不到行（handler.go 全程用这两个 key，没有 WithMsg）。 */
export const BAD_REQUEST_PROBLEM: BackendProblem = { code: 400, key: 'error.bad_request' }
export const NOT_FOUND_PROBLEM: BackendProblem = { code: 404, key: 'error.not_found' }

/**
 * 网关没就绪的两种 503：
 * gateway.go 的 s.gw == nil（管理面客户端没注入）与 cfg 没 Ready（部署级没配 URL/凭据）。
 */
export const GATEWAY_MISSING_PROBLEM: BackendProblem = { code: 503, key: 'error.gateway_missing' }
export const NOT_CONFIGURED_PROBLEM: BackendProblem = { code: 503, key: 'error.mail_not_configured' }

/** gateway.go:148 upstreamErr：上游非 2xx 一律 503，detail 是已打码的上游错误文本。 */
export const upstreamProblem = (detail: string): BackendProblem => ({
  code: 503,
  key: 'error.upstream_failed',
  args: [detail],
})

/** alias.go:96 / :112：唯一约束落在 (tenant_id, alias)，占用即 409。 */
export const ALIAS_TAKEN_PROBLEM: BackendProblem = { code: 409, key: 'error.alias_taken' }

/** password.go:115 恒 409：社区版每个邮箱只有一把口令，没有可单独吊销的第二把。 */
export const REVOKE_DENIED_PROBLEM: BackendProblem = { code: 409, key: 'error.second_password_unsupported' }

/** provision.go:108 / :112：已开通再点开通 = 409；地址没有域名部分 = 400。 */
export const ALREADY_PROVISIONED_PROBLEM: BackendProblem = { code: 409, key: 'error.already_provisioned' }
export const PROVISION_NO_DOMAIN_PROBLEM: BackendProblem = { code: 400, key: 'error.provision_domain_missing' }

/** maildomain service.go:252：normalizeDomain 之后域名为空 → 400，原因文本进 %s。 */
export const domainInvalidCheckProblem = (detail: string): BackendProblem => ({
  code: 400,
  key: 'error.domain_invalid_check',
  args: [detail],
})

/**
 * idgen.Parse + handler.go:18 paramID：TrimSpace 后是能被 int64 吃下的十进制数，且不为 0。
 * 返回规范化后的字符串；不合法返回 null（handler 回 400，而不是 404）。
 * 注意 strconv.ParseInt 接受前导负号，负数照样进查询、查不到才 404 —— 这里保持同一口径。
 */
const INT64_MAX = '9223372036854775807'

/**
 * idgen.Parse：查询参数与批量 ids 用的口径（handler.go 的 c.Query("userId") 与 parseIDs）。
 * strconv.ParseInt 吃得下就行——**0 与负数照收**：`?userId=0` 是「查没关联用户的行」，
 * `?ids=0` 是「删不到东西但确实执行了」，都回 200，不是 400。
 */
export function parseQueryId(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
  if (!/^-?\d+$/.test(s)) return null
  const neg = s.startsWith('-')
  const digits = s.replace(/^-/, '').replace(/^0+/, '')
  if (digits === '') return '0'
  if (digits.length > INT64_MAX.length || (digits.length === INT64_MAX.length && digits > INT64_MAX)) return null
  return (neg ? '-' : '') + digits
}

/**
 * idgen.Parse + handler.go:18 paramID：在 parseQueryId 之上多一条「不得为 0」。
 * 返回规范化后的字符串；不合法返回 null（此时回 400，而不是 404）。
 */
export function parseSnowflake(raw: string): string | null {
  const v = parseQueryId(raw)
  return v === null || v === '0' ? null : v
}

/**
 * model.go:56 domainOf：小写后必须恰好一个 @，且左右都非空。
 * 空串代表这个地址形如 local@domain 的检查没过（service.go:141 会因此 400）。
 */
export function domainOf(email: string): string {
  const e = String(email ?? '').toLowerCase().trim()
  const parts = e.split('@')
  if (parts.length !== 2) return ''
  const [local, domain] = parts
  return local && domain ? domain : ''
}

/**
 * model.go:41 isEnabled：空串与 enabled/active/1/true/正常 都算启用，其余算停用。
 * 状态决定「停用＝清空上游凭据、启用＝写回保管的口令」这条路径（directory.go:117 pushPrincipal）。
 */
const ENABLED_TOKENS = ['', 'enabled', 'active', '1', 'true', '正常']
export function isEnabled(status: string): boolean {
  const s = String(status ?? '').toLowerCase().trim()
  return ENABLED_TOKENS.includes(s)
}

/**
 * util.go:9 timeLayouts 的六种布局（parseTime 逐个试，全都不中就 400 invalid lastSyncAt）。
 * RFC3339Nano 要 T 与时区偏移；其余四种没有偏移，日期与时间之间 T 或空格各一种。
 */
const LAYOUTS: Array<{ re: RegExp; withTime: boolean }> = [
  { re: /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/, withTime: true },
  { re: /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}$/, withTime: true },
  { re: /^(\d{4})-(\d{2})-(\d{2}) \d{2}:\d{2}:\d{2}$/, withTime: true },
  { re: /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}$/, withTime: true },
  { re: /^(\d{4})-(\d{2})-(\d{2}) \d{2}:\d{2}$/, withTime: true },
  { re: /^(\d{4})-(\d{2})-(\d{2})$/, withTime: false },
]

/**
 * util.go:12 parseTime：空串与 null 都是「无值」（返回 true，表示可以入库为 NULL）。
 * 还要求日历上真有这一天、钟面上真有这一刻——Go 的 time.Parse 对 2 月 30 日报 day out of range、
 * 对 25:00 报 hour out of range，这里不能比它宽松。
 */
export function parseBackendTime(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true
  const v = String(raw).trim()
  if (v === '') return true
  const hit = LAYOUTS.find((l) => l.re.test(v))
  if (!hit) return false
  const [ys, ms, ds] = v.slice(0, 10).split('-').map(Number)
  const d = new Date(Date.UTC(ys, ms - 1, ds))
  if (d.getUTCFullYear() !== ys || d.getUTCMonth() !== ms - 1 || d.getUTCDate() !== ds) return false
  if (!hit.withTime) return true
  const clock = /[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(v.slice(10))
  if (!clock) return false
  const hh = Number(clock[1])
  const mm = Number(clock[2])
  const ss = clock[3] === undefined ? 0 : Number(clock[3])
  return hh <= 23 && mm <= 59 && ss <= 60 // 60 是闰秒，Go 接受
}

/** 与 service.go:64 Form.apply 一致：email 小写去空格，displayName / status 去空格。 */
export interface MailaccountFormInput {
  email?: unknown
  userId?: unknown
  displayName?: unknown
  quotaMb?: unknown
  status?: unknown
  lastSyncAt?: unknown
}

export interface NormalizedForm {
  email: string
  userId: string
  displayName: string
  quotaMb: number
  status: string
  lastSyncAt: string | null
}

/** idgen.go:129 ID.UnmarshalJSON："123" 与 123 都收，null 与空串是 0，其余一律 400。 */
export function jsonId(raw: unknown): { ok: boolean; value: string } {
  if (raw === null || raw === undefined) return { ok: true, value: '0' }
  if (typeof raw === 'number') return Number.isInteger(raw) ? { ok: true, value: String(raw) } : { ok: false, value: '' }
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (s === '') return { ok: true, value: '0' }
    const id = parseSnowflake(s)
    return id === null ? { ok: false, value: '' } : { ok: true, value: id }
  }
  return { ok: false, value: '' }
}

/**
 * 表单归一化 + 后端会给出的第一处拒绝。返回 error 时 mock 必须原样回那个状态码与那个 key，
 * 绝不像以前那样「参数不对也照样存」。
 * 顺序照 handler：先 BindJSON（JSON 类型 + binding 规则：email 必填、四个 max=255、int 字段），
 * 再 service.go 的形状校验（lastSyncAt 解析、email 形如 local@domain）。
 */
export function normalizeForm(
  f: MailaccountFormInput | null | undefined,
): { form?: NormalizedForm; code?: number; key?: string } {
  const body = (f ?? {}) as MailaccountFormInput
  // ShouldBindJSON 阶段：类型不对直接 400，Go 不会帮你把 true 当字符串用。
  // JSON 的 null 例外：encoding/json 会把 null 解成零值（"" 与 0），不算类型错误。
  if (body.email !== undefined && body.email !== null && typeof body.email !== 'string') return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  if (body.displayName !== undefined && body.displayName !== null && typeof body.displayName !== 'string') {
    return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  }
  if (body.status !== undefined && body.status !== null && typeof body.status !== 'string') return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  if (body.lastSyncAt !== undefined && body.lastSyncAt !== null && typeof body.lastSyncAt !== 'string') {
    return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  }
  if (body.quotaMb !== undefined && body.quotaMb !== null && (typeof body.quotaMb !== 'number' || !Number.isInteger(body.quotaMb))) {
    return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  }
  const uid = jsonId(body.userId)
  if (!uid.ok) return { code: 400, key: BAD_REQUEST_PROBLEM.key }

  const email = String(body.email ?? '').toLowerCase().trim()
  const displayName = String(body.displayName ?? '').trim()
  const status = String(body.status ?? '').trim()
  if (!email) return { code: 400, key: BAD_REQUEST_PROBLEM.key } // binding:"required" → Gin 报错，只有 key
  // binding:"max=255" 看的是**原始** JSON 值的长度，不是小写去空格之后的
  if (String(body.email ?? '').length > 255 || String(body.displayName ?? '').length > 255 || String(body.status ?? '').length > 255) {
    return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  }
  const timeStr = typeof body.lastSyncAt === 'string' ? body.lastSyncAt : null
  if (!parseBackendTime(timeStr)) return { code: 400, key: 'error.last_sync_bad' } // service.go:75
  if (!domainOf(email)) return { code: 400, key: 'error.email_format' } // service.go:144
  return {
    form: {
      email,
      userId: uid.value,
      displayName,
      status,
      quotaMb: Math.trunc(Number(body.quotaMb ?? 0)),
      lastSyncAt: timeStr && timeStr.trim() !== '' ? timeStr : null,
    },
  }
}

/**
 * alias.go 的判定顺序，整段照抄：
 * AliasForm 的 binding（required,max=255，看原始值）→ normalizeAlias（小写去空格后再看空/过长/形状）
 * → 是否开通 → 与主地址相同 → 不同域。
 * code 为 0 表示这几关都过了（重复与上游推送由 mock 在调用点继续判）。
 */
export function aliasProblem(
  rawAlias: unknown,
  opts: { provisioned: boolean; primaryEmail: string },
): { code: number; key: string; alias?: string } {
  const raw = String(rawAlias ?? '')
  if (raw === '') return { code: 400, key: BAD_REQUEST_PROBLEM.key } // binding:"required"
  if (raw.length > 255) return { code: 400, key: BAD_REQUEST_PROBLEM.key } // binding:"max=255"：走不到 normalizeAlias 那句「过长」
  const a = raw.toLowerCase().trim()
  if (a === '') return { code: 400, key: 'error.alias_empty' }
  if (a.length > 255) return { code: 400, key: 'error.alias_too_long' }
  if (!domainOf(a)) return { code: 400, key: 'error.alias_not_email' }
  if (!opts.provisioned) return { code: 400, key: 'error.alias_add_unprovisioned' }
  if (a === opts.primaryEmail.toLowerCase()) return { code: 400, key: 'error.alias_same_as_primary' }
  if (domainOf(a) !== domainOf(opts.primaryEmail)) return { code: 400, key: 'error.alias_same_domain' }
  return { code: 0, key: '', alias: a }
}

/**
 * dto.go:65 PasswordForm 的 binding（label max=255、expireDays 0..3650）+
 * password.go 的三道拒绝：未开通 / 已停用 / expireDays>0。
 * 顺序与后端一致：绑定失败先于业务判断，业务判断里 expireDays 排在网关之后。
 */
export function passwordIssueProblem(
  body: unknown,
  account: { provisioned: boolean; status: string },
): BackendProblem | null {
  const f = (body ?? {}) as { label?: unknown; expireDays?: unknown }
  if (f.label !== undefined && f.label !== null && typeof f.label !== 'string') return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  if (typeof f.label === 'string' && f.label.length > 255) return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  if (f.expireDays !== undefined && f.expireDays !== null && (typeof f.expireDays !== 'number' || !Number.isInteger(f.expireDays))) {
    return { code: 400, key: BAD_REQUEST_PROBLEM.key }
  }
  const expire = Number(f.expireDays ?? 0)
  if (expire < 0 || expire > 3650) return { code: 400, key: BAD_REQUEST_PROBLEM.key } // binding:"min=0,max=3650"
  if (!account.provisioned) return { code: 409, key: 'error.password_unprovisioned' }
  if (!isEnabled(account.status)) return { code: 409, key: 'error.password_disabled' }
  if (expire > 0) return { code: 409, key: 'error.expire_days_unsupported' }
  return null
}

/** provision.go:22 DefaultPasswordLabel：label 留空时后端就用它。 */
export const DEFAULT_PASSWORD_LABEL = '邮箱口令'

/** gateway.go:316 orDefault：去空格后为空就用默认值。 */
export function orDefaultLabel(v: unknown): string {
  const s = String(v ?? '').trim()
  return s === '' ? DEFAULT_PASSWORD_LABEL : s
}

const PW_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * provision.go:27 generateMailPassword：16 字节 → base64url 无填充 = 22 位，字符集只有 A-Za-z0-9-_。
 * mock 必须回同样的形状，否则用户照着界面里那把「xxxx-xxxx」小写短横线口令去配客户端，
 * 与真机上那把 22 位大小写混合的口令对不上（连长度都不一样）。
 * rand 可注入，便于用例断言字符集与长度。
 */
export function mailboxPassword(rand: () => number = Math.random): string {
  let out = ''
  for (let i = 0; i < 22; i++) out += PW_ALPHABET[Math.floor(rand() * PW_ALPHABET.length)]
  return out
}
