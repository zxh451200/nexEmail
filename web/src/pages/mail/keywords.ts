/**
 * 邮箱页的纯函数（关键字标签、未读判定、挑账号、能力判定）。
 *
 * 单独成文件是为了能被 `node --test` 直接跑到：api.ts 里夹着 react-query 与 `@/framework` 的
 * 请求封装，node 环境解析不了那条依赖链，纯函数留在里面等于没有闸。
 * 运行：cd web && node --test src/pages/mail/
 */
import type { BodyValue, Email, EmailBodyPart, JmapSession, Keywords, MailAccountItem } from './api.ts'

/** JMAP 的关键字键名带反斜杠（`\Seen`）。这里集中一处常量，避免各处手写转义各写各的。 */
export const KW_SEEN = '\\Seen'
export const KW_FLAGGED = '\\Flagged'
export const KW_ANSWERED = '\\Answered'
export const KW_FORWARDED = '\\Forwarded'
export const KW_JUNK = '$junk'

/**
 * 实测（Stalwart 0.16.26）：写进 `\Seen` 之后 `Email/get` 读回来是 `$seen`——
 * 服务器把规范里的 `\Xxx` 系统关键字改存成 `$xxx`（`\Flagged`→`$flagged`、
 * `\Answered`→`$answered`、`\Forwarded`→`$forwarded`，连 `$Important` 也压成 `$important`）。
 * 读侧只认 `\Seen` 的后果不是「少一个标签」而是**每封信都显示未读、标星点了没反应**，
 * 因为界面上的已读判定永远是 false。所以读的时候两种名字都要认，写的时候统一用 `\` 形式，
 * 让服务器自己去归一（实测两种写法落库后是同一个键）。
 */
export const KW_STORED_FORM: Record<string, string> = {
  [KW_SEEN]: '$seen',
  [KW_FLAGGED]: '$flagged',
  [KW_ANSWERED]: '$answered',
  [KW_FORWARDED]: '$forwarded',
}

/** 某个规范关键字在这封邮件上到底有没有——`\Xxx` 与服务器存的 `$xxx` 都算。 */
export function hasKeyword(keywords: Keywords | undefined, canonical: string): boolean {
  if (!keywords) return false
  return keywords[canonical] === true || keywords[KW_STORED_FORM[canonical]] === true
}

/**
 * 算出**完整的**目标关键字表。
 *
 * 必须发完整映射：实测 Stalwart 对 `Email/set.update.keywords` 是**整体替换**，不是
 * RFC 8621 说的增量合并——只发 `{"\\Seen":true}` 会把 `$flagged` 等其余关键字一并抹掉，
 * 用户点「标为已读」就顺手取消了标星。这里以当前表为底，按 patch 增删，并把服务器存过的
 * `$xxx` 归一回 `\Xxx`（同一个标记不许两种名字并存），未知关键字原样保留。
 *
 * 第二件事：**被取消的关键字要显式发 false，不能靠省略**。省略在替换语义下确实是删掉，
 * 但在规范描述的合并语义下含义正好相反（等于「保持原样」）——那样一来，只要上游哪天
 * 回归规范，取消标星/取消已读就会变成「点了没反应」，而我们自己的测试全是绿的。
 * 显式 false 在两种语义下都是删除，所以这张表对两种服务器行为都安全。
 */
export function applyKeywords(current: Keywords | undefined, patch: Record<string, boolean | null>): Record<string, boolean> {
  const storedToCanonical = new Map<string, string>()
  for (const [canonical, stored] of Object.entries(KW_STORED_FORM)) storedToCanonical.set(stored, canonical)
  const normalize = (name: string) => storedToCanonical.get(name) ?? name

  const desired: Record<string, boolean> = {}
  for (const [name, on] of Object.entries(current ?? {})) {
    // 实测服务器每个标记只回一种名字。万一两种同时出现且互相矛盾，以 true 为准：
    // 把「已标星/已读」多显示一个比少显示一个安全，界面上也不会因此丢数据。
    if (on === true) desired[normalize(name)] = true
  }
  for (const [name, on] of Object.entries(patch)) {
    const canonical = normalize(name)
    if (on === true) desired[canonical] = true
    else delete desired[canonical]
  }

  // 底表里出现过的每个名字都要有交代：留下的发 true，删掉的发 false
  const names = new Set([...Object.keys(desired), ...Object.keys(current ?? {}).map(normalize), ...Object.keys(patch).map(normalize)])
  const out: Record<string, boolean> = {}
  for (const name of names) out[name] = desired[name] === true
  return out
}

export function isUnread(email: Email | undefined): boolean {
  return !!email && !hasKeyword(email.keywords, KW_SEEN)
}

export function isFlagged(email: Email | undefined): boolean {
  return !!email && hasKeyword(email.keywords, KW_FLAGGED)
}

/** 邮件关键字标签：标星 / 已回复 / 已转发 / 垃圾 */
export function keywordsLabel(keywords: Keywords | undefined, t: (key: string) => string): string[] {
  const out: string[] = []
  if (!keywords) return out
  if (hasKeyword(keywords, KW_FLAGGED)) out.push(t('mail.tag.flagged'))
  if (hasKeyword(keywords, KW_ANSWERED)) out.push(t('mail.tag.answered'))
  if (hasKeyword(keywords, KW_FORWARDED)) out.push(t('mail.tag.forwarded'))
  if (keywords[KW_JUNK]) out.push(t('mail.tag.junk'))
  return out
}

/**
 * 列表摘要（邮件列表「摘要」列唯一的数据来源）。
 *
 * 首选 `preview`：实测（正常模式 Stalwart 0.16.26）`Email/get` 默认属性集就回这个键，
 * 值是正文前缀纯文本。此前这里记的是「preview 不是 Email 属性、写了也不返回」，
 * 那条观测来自一台 bootstrap 中的坏实例（它连 `Email/query` 都只回 serverUnavailable），
 * 把坏实例的观测当成服务器行为，代价是列表页为拿摘要去请求整页正文部件。
 * 现在列表只请求 `preview` 一个属性。
 *
 * 兜底仍走正文部件（`textBody`/`htmlBody` + `bodyValues`）：给值的服务器与 mock 走这条路。
 * 注意别指望它在 Stalwart 上有效——实测 `bodyValues` 恒为空 map。
 *
 * `preview` 按原样使用，**不剥标签**：规范说它是纯文本，而剥标签会把正文里合法的
 * `<`（「a < b」）一起吃掉。空白折叠和截断照做。
 *
 * 三条硬约束：
 *  - 只产出**纯文本**。html 兜底走的是「去标签 + 解实体」，绝不把 HTML 字符串交出去，
 *    调用点把它当普通字符串渲染（React 自带转义），所以这一列不可能变成 XSS 面。
 *  - 拿不到就返回空串，不许拿别的字段（收件人、主题）冒充正文。
 *  - 对「部件在但值拿不到」全部容错：`fetchBodyValues:false` 的回包、值被
 *    `maxBodyValueBytes` 截到 0 字节、`partId` 在 `bodyValues` 里查无此键、
 *    外层 multipart 的 `partId` 是 null —— 每一种都只是「这个部件没有文本」，
 *    继续找下一个，最终没有就是空串。
 *
 * `maxChars` 口径是**字符数**（码点），不是字节：按 UTF-16 长度切会把 emoji 切成半个，
 * 按字节切会把汉字切成半个。0 / 负数 / NaN 给空串（宁可不显示也不给整段），
 * `Infinity` 视为不限量。
 */
export function snippetFrom(email: Email | null | undefined, maxChars: number): string {
  if (!email) return ''
  // `!(maxChars > 0)` 而不是 `maxChars <= 0`：NaN 走前面那条（NaN 的任何比较都是 false），
  // Infinity 则合法地表示「不截」。
  if (!(maxChars > 0)) return ''
  const limit = Math.floor(maxChars)
  const preview = typeof email.preview === 'string' ? email.preview : ''
  if (preview.trim()) return clip(collapseSpace(preview), limit)
  const text = firstBodyValue(email.textBody, email.bodyValues)
  if (text) return clip(collapseSpace(text), limit)
  // 只有 html 的邮件（绝大多数营销信）：去掉标签后当前缀
  const html = firstBodyValue(email.htmlBody, email.bodyValues)
  if (html) return clip(collapseSpace(decodeEntities(stripHtmlMarkup(html))), limit)
  return ''
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  num: '#', bull: '•', middot: '·', mdash: '—', ndash: '–', hellip: '…', copy: '©', trade: '™',
}

/** `bodyValues` 的键是 partId；取第一个真的带非空白文本的部件值。 */
function firstBodyValue(parts: EmailBodyPart[] | undefined, values: Record<string, BodyValue> | undefined): string {
  if (!Array.isArray(parts) || parts.length === 0) return ''
  if (!values || typeof values !== 'object') return ''
  for (const part of parts) {
    const partId = typeof part?.partId === 'string' ? part.partId : ''
    if (!partId) continue
    // 按键判定而不是 `values[partId]` 直接取值：JMAP 的 partId 是服务器给的不透明字符串，
    // 撞上 `constructor` / `__proto__` 这类继承键时不能把原型上的东西当正文读出来。
    if (!Object.prototype.hasOwnProperty.call(values, partId)) continue
    const value = values[partId]?.value
    if (typeof value !== 'string') continue
    // 只有空白的值不算内容：正文被 maxBodyValueBytes 截到 0 字节时就是这个形状
    if (value.trim() === '') continue
    return value
  }
  return ''
}

/** 删掉标签与注释；标签换成空格而不是删掉——`<p>甲</p><p>乙</p>` 压成空串会粘成「甲乙」。 */
function stripHtmlMarkup(html: string): string {
  return html
    // script/style 必须整块删：只剥标签会把里面的代码变成「看起来像正文」的文字
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<[^>]*>/g, ' ')
}

/**
 * 解实体放在**剥标签之后**：`&lt;p&gt;` 先解成 `<p>` 就会被下一步当成标签吃掉，
 * 顺序反了摘要里会少内容。未知实体原样留着（宁可露出 `&copy;` 也不编内容）。
 */
function decodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10fffd) return ''
      try {
        return String.fromCodePoint(code)
      } catch {
        return ''
      }
    }
    const key = body.toLowerCase()
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : whole
  })
}

/** 表格一行放得下：纯文本部件里的换行与连续空白压成一个空格。 */
function collapseSpace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function clip(value: string, maxChars: number): string {
  const chars = Array.from(value)
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('')
}

/**
 * 取第一个**能用**的邮箱账号：`provisioned` 为真（上游账号 id 与凭据都在台账里）。
 * 不能直接拿列表第一行 —— 没开通的行没有凭据，代理会 403，用户看到的是空白邮箱。
 */
export function firstUsableAccount(list: MailAccountItem[] | undefined): MailAccountItem | undefined {
  // trim 不是洁癖：一栏空白字符串在代理侧会拼出一个不存在的 accountId，
  // 表现是「进了邮箱页但全是 403」，比挑到可用行更难查。
  return list?.find((a) => a.provisioned && a.stalwartAccountId.trim() !== '')
}

/** 多账号：优先用用户上次选中的已开通账号，失效/越权则回落到第一个可用账号。 */
export function chooseMailAccount(
  list: MailAccountItem[] | undefined,
  storedId: string | null | undefined,
): MailAccountItem | undefined {
  const usable = (list ?? []).filter((a) => a.provisioned && a.stalwartAccountId.trim() !== '')
  if (storedId) {
    const hit = usable.find((a) => a.stalwartAccountId === storedId)
    if (hit) return hit
  }
  return usable[0]
}

/**
 * 把 JMAP 的 problem type（以及我们自己抛的 `jmap/*` token）换成能上界面的文案 key。
 *
 * 这些地方原本是直接把机器名贴到用户脸上的：`发送失败：invalidResultReference`、
 * `unsupportedFilter`——用户读不懂，也没有一条能对照到「到底哪一步没成」。
 * 认不出的仍然带原文回显（`mail.reason.other` 的 `{{reason}}`），排查时不丢线索。
 * 比较一律小写：JMAP 的 type 是小写开头驼峰，而我们抛的 token 里混着 `-` 和 `/`。
 */
/** 映射表本身对外可见：字典覆盖闸要按它逐项核对，手写一遍就等于没有闸。 */
export const REASON_KEYS: Record<string, string> = {
  statemismatch: 'mail.reason.stateMismatch',
  cannotcalculatechanges: 'mail.reason.stateMismatch',
  unsupportedfilter: 'mail.reason.unsupportedFilter',
  invalidarguments: 'mail.reason.invalidArguments',
  invalidproperties: 'mail.reason.invalidProperties',
  invalidresultreference: 'mail.reason.invalidReference',
  notfound: 'mail.reason.notFound',
  mailboxhaschild: 'mail.reason.mailboxHasChild',
  mailboxhasemail: 'mail.reason.mailboxHasEmail',
  forbidden: 'mail.reason.forbidden',
  serverunavailable: 'mail.reason.serverUnavailable',
  unknownmethod: 'mail.reason.unknownMethod',
  'jmap/set-failed': 'mail.reason.setFailed',
  'jmap/created-id-missing': 'mail.reason.setFailed',
  'jmap/save-failed': 'mail.reason.setFailed',
  'jmap/problem': 'mail.reason.unknown',
}

export function reasonKey(reason: unknown): string {
  const raw = typeof reason === 'string' ? reason.trim() : ''
  if (!raw) return 'mail.reason.unknown'
  return REASON_KEYS[raw.toLowerCase()] ?? 'mail.reason.other'
}

/**
 * 数据面读取失败时该对用户说哪句话。
 *
 * 为什么需要这个函数：`GET /mail/accounts` 只要 `mail:view` 就能过，而 `POST /mail/jmap`
 * 要 `mail:use`。所以一个只被分到 `mail:view` 的角色**进得来**，接着所有数据面调用都 403，
 * 而这些请求都是 `silent` 的（不打全局 toast）——以前列表只会显示「这里空空如也」，
 * 把权限问题伪装成「没有邮件」。README 里写死了这个坑是「最容易踩的配错」，
 * 那就不能让界面替它保密。四种失败要分开说：没权限 / 连不上 / 服务不可用 / 其它读取失败。
 *
 * 服务端那句（`ApiError.message`）是后端已经本地化过的，比这里任何通用文案都具体
 * （例如「这个账号还没绑定邮箱」），能安全引用就引用它。但两种情况必须丢掉它：
 * 空串，以及**长得像 key/机器名**的串（`error.forbidden`、JMAP 的 `unsupportedFilter`）——
 * 那种东西贴到界面上就是用户读不懂的术语。
 */
export interface DataPlaneErrorLike {
  status?: number
  code?: number
  message?: string
}

/** 没有空格、只由标识符字符组成 ⇒ 是个 key 或机器名，不是给人看的一句话。 */
function looksLikeRawToken(s: string): boolean {
  return !/\s/.test(s) && /^[A-Za-z0-9_.:/-]+$/.test(s)
}

export function dataPlaneFailureText(err: DataPlaneErrorLike | null | undefined, t: (key: string) => string): string {
  const raw = (err?.message ?? '').trim()
  const usable = raw !== '' && !looksLikeRawToken(raw)
  // 网络层失败时框架给的是 -1；JMAP 的 problem 可能没有 status，退回它带的 code。
  const st = typeof err?.status === 'number' && err.status !== 0 ? err.status : err?.code
  if (st === -1) return t('mail.list.networkFailed')
  if (st === 403) return usable ? raw : t('mail.list.forbidden')
  if (typeof st === 'number' && st >= 500) return t('mail.list.unavailable')
  return usable ? raw : t('mail.list.failed')
}

/**
 * 服务端是否真的 advertise 某个 JMAP 能力。
 * 能力名要**精确匹配**（`urn:ietf:params:jmap:vacationresponse` 这类），
 * 大小写按 JMAP 的 URI 规则原样比较，不做前缀判断——前缀会把
 * `urn:ietf:params:jmap:mail` 也算成 `urn:ietf:params:jmap:mail-xxx`。
 */
export function sessionHasCapability(session: JmapSession | undefined, cap: string): boolean {
  if (!session || !cap) return false
  return Object.prototype.hasOwnProperty.call(session.capabilities ?? {}, cap)
}

/**
 * 附件是否超过代理给的上限（session 的 `maxAttachmentBytes`）。
 * 上限不知道（老后端/没下发）就返回 false —— 这时由代理拒，前端不许自己编一个数，
 * 否则会拒掉本来允许的文件。边界：正好等于上限算允许（代理也是「大于才拒」）。
 */
export function exceedsAttachmentLimit(sizeBytes: number, limitBytes: number | undefined): boolean {
  if (!limitBytes || limitBytes <= 0) return false
  return sizeBytes > limitBytes
}

/** JMAP set 方法响应里与本判定相关的部分（不依赖整个 SetResponse，方便单测）。 */
export interface SetLike {
  created?: Record<string, unknown> | null
  updated?: Record<string, unknown> | null
  notCreated?: Record<string, unknown> | null
  notUpdated?: Record<string, unknown> | null
}

/**
 * 判定一次 JMAP 写操作到底有没有落到对象上。**方法 ok 不等于对象写成功**：
 * 失败放在 notCreated / notUpdated 里，HTTP 与 methodResponses 照旧正常。
 *
 * 这是同一类坑的第二处（第一处是 VacationResponse，真机实测见过）。只要调用点写成
 * 「await 没抛错就算成功」，用户就会看到「已发送 / 已保存」而实际什么都没发生。判据：
 *  - create：notCreated 里有这个别名 ⇒ 失败；created 里没有这个别名 ⇒ 也算失败（没有写入证据）；
 *  - update：notUpdated 非空 ⇒ 失败；updated 里没这个键 ⇒ 也算失败。
 *    注意 updated 的值是 null 属于**成功**形态，所以判键在不在，不判真值。
 */
export function setWriteFailed(
  res: SetLike,
  alias: string | null | undefined,
  mode: 'create' | 'update',
): { failed: boolean; reason?: string } {
  if (!alias) return { failed: false }
  const reasonOf = (v: unknown): string | undefined => {
    if (typeof v === 'string') return v
    if (v && typeof v === 'object') {
      const t = (v as { type?: unknown }).type
      if (typeof t === 'string') return t
    }
    return undefined
  }
  if (mode === 'create') {
    const nc = res.notCreated
    if (nc && Object.prototype.hasOwnProperty.call(nc, alias)) {
      return { failed: true, reason: reasonOf(nc[alias]) ?? 'notCreated' }
    }
    if (!res.created || !Object.prototype.hasOwnProperty.call(res.created, alias)) {
      return { failed: true, reason: 'jmap/missing-created-entry' }
    }
    return { failed: false }
  }
  const nu = res.notUpdated
  if (nu && Object.prototype.hasOwnProperty.call(nu, alias)) {
    return { failed: true, reason: reasonOf(nu[alias]) ?? 'notUpdated' }
  }
  // notUpdated 里只有**别人**的键不算本次失败：批量写里部分成功是正常形态，
  // 把邻居的失败报成本次失败会让调用方丢掉一次真实成功的写入。
  if (!res.updated || !Object.prototype.hasOwnProperty.call(res.updated, alias)) {
    return { failed: true, reason: 'jmap/missing-updated-entry' }
  }
  return { failed: false }
}

/**
 * update 类写操作里，**哪几个 id 没有写入证据**。
 *
 * 判据只有一条：id 出现在 `updated` 里才算改到（值 null 也算，判键不判真值）；
 * 在 `notUpdated` 里、或者两边都没有的，一律算失败。
 *
 * 之前线上写的是"看 notUpdated 是不是空、以及拿**第一个** id 试一下"——
 * 于是只要首封成功，同批里被上游静默丢掉的其余邮件全被报成"已移动"。
 * 批量写必须逐 id 判：部分成功是正常形态，把部分成功报成全成功不是。
 */
export function failedUpdateIds(res: SetLike, requested: string[]): string[] {
  if (requested.length === 0) return []
  const nu = res.notUpdated ?? {}
  const updated = new Set(Object.keys(res.updated ?? {}))
  return requested.filter((id) => Object.prototype.hasOwnProperty.call(nu, id) || !updated.has(id))
}

/**
 * 读/未读状态变化时，各邮箱未读数的增量（纯逻辑）。
 *
 * 侧栏角标来自 `Mailbox/get` 的缓存；服务端要等下一次轮询才会把新数字送回来。
 * 乐观更新能让角标"立刻跟手"，但必须只对**真的发生了翻转**的邮件计数——
 * 已读的再标已读不该让数字往下掉，一次操作里混合状态也要逐封算。
 * 失败时调用方用相反的增量回滚（或直接 invalidate 拿服务端真值）。
 */
export function unreadDeltaByMailbox(
  emails: Array<{ id: string; mailboxIds?: Record<string, boolean> | null; keywords?: Record<string, boolean> | null }>,
  ids: string[],
  nowSeen: boolean,
): Record<string, number> {
  const out: Record<string, number> = {}
  const byId = new Map(emails.map((e) => [e.id, e]))
  for (const id of ids) {
    const e = byId.get(id)
    if (!e) continue
    const kw = e.keywords ?? {}
    const wasSeen = kw['$seen'] === true || kw['\Seen'] === true
    if (wasSeen === nowSeen) continue
    const delta = nowSeen ? -1 : 1
    for (const mb of Object.keys(e.mailboxIds ?? {})) {
      if (e.mailboxIds?.[mb] !== true) continue
      out[mb] = (out[mb] ?? 0) + delta
    }
  }
  return out
}

export interface DestroyLike {
  destroyed?: unknown
  notDestroyed?: Record<string, unknown> | null
}

/**
 * 判定一次 `destroy` 到底删掉了哪些。**方法 ok 不等于对象删掉了**：
 * 上游有两种"看起来成功、其实没动"的形态，都实测见过（`updateEmails` 那次最典型）——
 * 回 `ok` 但 `destroyed` 空、且 `notDestroyed` 也空。此时客户端若只看"没抛错"，
 * 就会把一次完全没发生的删除报成"已删除"。
 *
 * 判据：请求里的 id 必须出现在 `destroyed` 里才算删掉；出现在 `notDestroyed` 或
 * 两边都没有的，一律算失败（后者给 `jmap/missing-destroyed-entry`）。
 * 同时避免把**别的** id（不是这次请求的）算进本次结果。
 */
export function destroyOutcome(
  res: DestroyLike,
  requested: string[],
): { destroyed: string[]; failed: Array<{ id: string; reason: string }> } {
  const typeOf = (v: unknown): string => {
    if (typeof v === 'string') return v
    if (v && typeof v === 'object') {
      const t = (v as { type?: unknown }).type
      if (typeof t === 'string') return t
    }
    return 'notDestroyed'
  }
  const listed = Array.isArray(res.destroyed) ? res.destroyed.filter((x): x is string => typeof x === 'string') : []
  const nd = res.notDestroyed ?? {}
  const destroyed: string[] = []
  const failed: Array<{ id: string; reason: string }> = []
  for (const id of requested) {
    const inNot = Object.prototype.hasOwnProperty.call(nd, id)
    if (listed.includes(id) && !inNot) destroyed.push(id)
    else failed.push({ id, reason: inNot ? typeOf(nd[id]) : 'jmap/missing-destroyed-entry' })
  }
  return { destroyed, failed }
}

/**
 * create 类写操作的唯一收口：先看 notCreated/缺键，再把 created 里的真实 id 抠出来。
 *
 * 单独成函数是因为「键在但值是 null」这一种（部分实现会这么回）既不算 notCreated，
 * 又拿不到 id：放过的话调用方以为自己存好了，下一次保存**再 create 一封**，
 * 草稿箱里就是 N 份重复。所以拿不到 id 必须等同失败。
 */
export function createdIdOf(res: SetLike, alias: string): { ok: boolean; id?: string; reason?: string } {
  const bad = setWriteFailed(res, alias, 'create')
  if (bad.failed) return { ok: false, reason: bad.reason }
  const v = res.created?.[alias]
  const id = typeof v === 'string' ? v : (v && typeof v === 'object' ? (v as { id?: unknown }).id : undefined)
  if (typeof id !== 'string' || id === '') return { ok: false, reason: 'jmap/created-id-missing' }
  return { ok: true, id }
}

/**
 * 判定 VacationResponse/set 到底有没有写进去。
 *
 * 两条实测出来的形状，都得照办：
 *  1. 方法 ok **不等于**对象写成功：失败放在 `notUpdated`/`notCreated` 里，方法响应照样是 ok；
 *  2. 成功时 Stalwart 回的是 `updated:{singleton:null}`——值是 null，不是对象。
 *     所以判据必须是「键在不在」，写成 `if (res.updated?.[id])` 会把每一次成功都读成失败。
 */
export function vacationSetOutcome(res: SetLike, existingId?: string | null): { ok: boolean; id?: string } {
  if (existingId) {
    if (res.notUpdated && Object.prototype.hasOwnProperty.call(res.notUpdated, existingId)) return { ok: false }
    if (res.updated && Object.prototype.hasOwnProperty.call(res.updated, existingId)) return { ok: true, id: existingId }
    return { ok: false }
  }
  if (res.notCreated && Object.keys(res.notCreated).length > 0) return { ok: false }
  if (!res.created || !Object.prototype.hasOwnProperty.call(res.created, 'vacation')) return { ok: false }
  const v = res.created.vacation
  const id = typeof v === 'string' ? v : (v as { id?: string } | null | undefined)?.id
  return { ok: true, id: id ?? 'singleton' }
}

/** 实测 `EmailSubmission/get.deliveryStatus` 每项的形状（`delivered` 是 yes/no 词，不是布尔） */
export interface DeliveryEntry {
  delivered?: string
  smtpReply?: string
  displayed?: string
}

/**
 * 投递回执汇总（实测：`deliveryStatus` 按收件人地址键，形如
 * `{"someone@probe.test":{"delivered":"no","smtpReply":"550 5.1.2 Mailbox does not exist.","displayed":"unknown"}}`）。
 *
 * 「信交给服务器」不等于「信送到了」：本机实测提交成功后立刻就能读到 550 退回原文，
 * 而界面以前只说「已交给服务器发送」，被退回的人永远不知道。
 * 只认 yes/no 两种值；别的（含缺键、空串、`pending` 之类）一律算「不知道」——
 * 不知道就不许猜成成功，也不许报成失败。
 */
export function deliverySummary(status: Record<string, DeliveryEntry> | null | undefined): {
  rejected: Array<{ to: string; reply: string }>
  delivered: number
  unknown: number
} {
  const out: { rejected: Array<{ to: string; reply: string }>; delivered: number; unknown: number } = {
    rejected: [],
    delivered: 0,
    unknown: 0,
  }
  if (!status || typeof status !== 'object') return out
  for (const [to, entry] of Object.entries(status)) {
    const flag = typeof entry?.delivered === 'string' ? entry.delivered.trim().toLowerCase() : ''
    if (flag === 'yes') out.delivered += 1
    else if (flag === 'no') out.rejected.push({ to, reply: (entry?.smtpReply ?? '').trim() })
    else out.unknown += 1
  }
  return out
}
