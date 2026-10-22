/**
 * 邮箱 webmail 的类型定义 + NexAdmin 侧 REST 封装。
 *
 * 两条通道：
 * 1) NexAdmin 自有 REST（/mail/session、/mail/accounts、/mail/blob/*、/maildomains/:id/check、/users）
 *    —— 一律走 framework 的 axios：会话注入、错误 toast、mock 拦截都在这一层。
 * 2) JMAP 方法调用（POST /mail/jmap）
 *    —— 由 ./jmap.ts 封装，本文件只放它的类型。
 *
 * 所有 ID 都是 string（雪花 / JMAP 不透明 id），前端不做数值运算。
 */
import { useQuery } from '@tanstack/react-query'
import { api } from '@/framework/request/http'
import type { Page } from '@/framework/request/types'
import type { MaildomainCheckItem, MaildomainCheckResponse } from '../maildomain/api'

/* ------------------------------------------------------------------ */
/* JMAP 基础                                                           */
/* ------------------------------------------------------------------ */

/** JMAP 里一切 id 都是不透明字符串 */
export type Id = string

/** `\Seen` 已读、`\Flagged` 标星；业务自定义用 `$xxx` */
export type Keywords = Record<string, boolean>

export interface EmailAddress {
  name?: string | null
  email?: string | null
}

/** GET /mail/session：后端改写过的 JMAP session 文档，url 模板全部指向本站代理 */
export interface JmapSession {
  username: string
  apiUrl: string
  uploadUrl: string
  downloadUrl: string
  /** 一期无推送，代理不返回该字段（前端退回轮询） */
  eventSourceUrl?: string
  /** 代理补充：邮件服务的主机名（取自部署时配置的 base），客户端配置页用它 */
  imapHost?: string
  smtpHost?: string
  /** 代理补充：单附件上限（字节），来自后台 mail.max_attachment_mb。撰写框用它做上传前拦截 */
  maxAttachmentBytes?: number
  capabilities: Record<string, Record<string, unknown>>
  accounts: Record<Id, JmapAccount>
  primaryAccounts: Record<string, Id>
  state?: string
  /** 代理可能补充的字段，容忍存在 */
  [extra: string]: unknown
}

export interface JmapAccount {
  id: Id
  name: string
  isPersonal?: boolean
  isDelegated?: boolean
  quota?: number
  accountCapabilities?: Record<string, unknown>
}

export interface BlobRef {
  blobId: Id
  size: number
  type: string
  name?: string | null
  /** 内联图片的 Content-ID */
  cid?: string | null
}

/* ------------------------------------------------------------------ */
/* JMAP 对象（只声明本项目用到的属性）                                    */
/* ------------------------------------------------------------------ */

export interface Mailbox {
  id: Id
  name: string
  parentId?: Id | null
  role?: string | null
  sortOrder?: number
  totalEmails?: number
  unreadEmails?: number
  totalThreads?: number
  unreadThreads?: number
  myRights?: string[]
  isSubscribed?: boolean
}

export interface EmailBodyPart extends BlobRef {
  partId?: string | null
  subParts?: EmailBodyPart[]
  /** 实测正常模式的 Stalwart 会在部件上给 charset（"utf-8"），下载解码要用它而不是默认 UTF-8 */
  charset?: string | null
  /** "attachment" / "inline"；实测只有 create 时显式写了它，MIME 才有 Content-Disposition */
  disposition?: string | null
}

export interface BodyValue {
  partId: string
  /** RFC 8621 的 bodyValues 值是 { partId, value } 对象，不是裸字符串 */
  value: string
  charset?: string
}

export interface Email {
  id: Id
  /** 整封 MIME 的消息级 blobId；只用于"下载原始邮件"，不要拿它当正文部件 */
  blobId?: Id | null
  threadId?: Id | null
  mailboxIds?: Record<Id, boolean>
  /** 建树用：RFC 8621 的 messageId / inReplyTo / references（都是字符串数组） */
  messageId?: string[]
  inReplyTo?: string[]
  references?: string[]
  from?: EmailAddress[]
  to?: EmailAddress[]
  cc?: EmailAddress[]
  bcc?: EmailAddress[]
  sender?: EmailAddress[]
  replyTo?: EmailAddress[]
  subject?: string
  receivedAt?: string
  sentAt?: string
  size?: number
  keywords?: Keywords
  bodyStructure?: EmailBodyPart
  textBody?: EmailBodyPart[]
  htmlBody?: EmailBodyPart[]
  attachments?: EmailBodyPart[]
  bodyValues?: Record<string, BodyValue>
  /**
   * 实测（正常模式 0.16.26）`Email/get` 默认属性集就回这个键，值是正文前缀纯文本。
   * 之前记的「服务器不返回 preview」是 bootstrap 坏实例上的观测，已作废。
   */
  preview?: string
  headers?: Record<string, string[]>
  [extra: string]: unknown
}

export interface EmailSubmission {
  id: Id
  emailId: Id
  identityId?: Id
  threadId?: Id | null
  queueId?: string | null
  status?: string | null
  undoStatus?: string | null
  deliveryTime?: string | null
  [extra: string]: unknown
}

export interface Identity {
  id: Id
  name: string
  email: string
  replyTo?: EmailAddress[]
  /** 实测属性名是 textSignature（写成 signature 上游不给值），见 jmap.ts 的 Identity/get */
  textSignature?: string | null
  htmlSignature?: boolean | string | null
  [extra: string]: unknown
}

/**
 * RFC 8621 §4.1 Email/query/filterCondition——按**实测白名单**列。
 *
 * 实测（正常模式 Stalwart 0.16.26）认这些：`inMailbox` `inMailboxOtherThan` `inThread`
 * `hasKeyword` `notKeyword` `all/some/noneInThreadHaveKeyword` `hasAttachment`
 * `from` `to` `cc` `subject` `body` `text` `after` `before`。
 * 不认这些，而且是方法层 `unsupportedFilter`、整条 query 没有结果（不是返回全集）：
 * `unseen` `flagged` `attached` `isUnread` `keywords` `NOT`——所以这里**故意不声明它们**，
 * 写错的名字只会撞到 `[extra]` 上，不会伪装成一个合法条件。
 * 「只看未读」写 `notKeyword:"\\Seen"`，附件写 `hasAttachment`。
 * 另外 `inThread` 对 JMAP 建出来的邮件没用（实测回复各拿新 threadId），线程分组在 ./threads.ts。
 */
export interface EmailFilter {
  inMailbox?: Id | null
  inMailboxOtherThan?: Id[] | null
  inThread?: Id | null
  hasKeyword?: string | null
  notKeyword?: string | null
  hasAttachment?: boolean | null
  from?: string | null
  to?: string | null
  cc?: string | null
  subject?: string | null
  body?: string | null
  text?: string | null
  after?: string | null
  before?: string | null
  [extra: string]: unknown
}

/** VacationResponse：单对象，不写脚本 */
export interface VacationResponse {
  id: Id
  isEnabled: boolean
  fromDate?: string | null
  toDate?: string | null
  subject: string
  textBody: string
  htmlBody?: string
}

export interface Thread {
  id: Id
  emailIds: Id[]
}

/* ------------------------------------------------------------------ */
/* JMAP 请求 / 响应契约                                                 */
/* ------------------------------------------------------------------ */

export type MethodCall = [method: string, args: Record<string, unknown>, callId: string]

export interface JmapRequest {
  using: string[]
  methodCalls: MethodCall[]
  createdIds?: Record<string, string>
}

export interface JmapResponse {
  methodResponses: Array<[method: string, result: Record<string, unknown>, callId: string]>
  sessionId?: string
  createdIds?: Record<string, string>
  accountSessionState?: Record<string, string>
}

export interface ProblemDetails {
  type: string
  status?: number
  detail?: string
  instance?: string
  canCall?: string[]
}

/** 单个方法调用的结果；problem 非空表示该调用失败（JMAP 用 200 + problem 表达错误） */
export interface CallResult<T = Record<string, unknown>> {
  callId: string
  method: string
  ok: boolean
  data: T | null
  problem: ProblemDetails | null
}

/* ------------------------------------------------------------------ */
/* 本项目选定的邮箱账号（session + /mail/accounts 合成）                  */
/* ------------------------------------------------------------------ */

/** GET /mail/accounts —— 本用户名下邮箱（形状照 internal/modules/mailaccount 的 View 白名单） */
export interface MailAccountItem {
  id: string
  email: string
  /** 上游账号对象 id，同时就是它的 JMAP accountId（实测两者相等）。字段名与后端 View 一致，别自造 */
  stalwartAccountId: string
  /** 没开通的行没有可用凭据，代理会 403，所以选账号时要看它 */
  provisioned: boolean
  displayName: string
  quotaMb: number
  status: string
}

const MAIL_CAP = 'urn:ietf:params:jmap:mail'

export function useMailAccounts(enabled = true) {
  return useQuery({
    queryKey: ['mail', 'accounts'],
    enabled,
    queryFn: () => api.get<MailAccountItem[]>('/mail/accounts'),
    staleTime: 60_000,
  })
}

export const SELECTED_ACCOUNT_KEY = 'nexmail-selected-account'

/** 多账号选择只存 Stalwart accountId；换用户/账号失效时由 chooseMailAccount 回落。 */
export function storedAccountId(): string | null {
  try {
    return localStorage.getItem(SELECTED_ACCOUNT_KEY)
  } catch {
    return null
  }
}

export function storeAccountId(id: string): void {
  try {
    localStorage.setItem(SELECTED_ACCOUNT_KEY, id)
  } catch {
    // 隐私模式下 localStorage 可能不可写；不阻断切换，只是下次回到第一个账号
  }
}

export function useJmapSession(accountId?: string | null, enabled = true) {
  return useQuery({
    queryKey: ['mail', 'session', accountId ?? 'auto'],
    enabled,
    // session 指向本站代理地址，不含任何 Stalwart 凭据，可长时间复用
    staleTime: 5 * 60_000,
    queryFn: () =>
      api.get<JmapSession>(
        accountId ? `/mail/session?accountId=${encodeURIComponent(accountId)}` : '/mail/session',
      ),
  })
}

/** 从 session 里取 accountId：优先 primaryAccounts，其次 accounts 唯一项 */
export function accountIdFromSession(session: JmapSession | undefined, prefer?: string): Id | null {
  if (!session) return null
  if (prefer && session.accounts?.[prefer]) return prefer
  const primary = session.primaryAccounts?.[MAIL_CAP]
  if (primary) return primary
  const ids = Object.keys(session.accounts ?? {})
  return ids[0] ?? null
}

/* ------------------------------------------------------------------ */
/* Blob 上传 / 下载（走代理，浏览器不接触 Stalwart）                      */
/* ------------------------------------------------------------------ */

import { stripApiBase } from './paths'

const API_BASE = import.meta.env.VITE_API_BASE || '/api/v1'

// 框架默认 20s 超时（framework/request/http.ts）对 25MB 附件太紧，二进制单独放宽。
const BLOB_TIMEOUT = 180_000

/** 模板缺省值：与后端代理 session 改写的形状一致（type/name 走 query，避免 MIME 里的斜杠被吃） */
const DEFAULT_UPLOAD_TPL = `${API_BASE}/mail/blob/{accountId}`
const DEFAULT_DOWNLOAD_TPL = `${API_BASE}/mail/blob/{accountId}/{blobId}?type={type}&name={name}`

let uploadTpl = DEFAULT_UPLOAD_TPL
let downloadTpl = DEFAULT_DOWNLOAD_TPL

/**
 * 用 session 自报的模板覆盖缺省值（RFC 8620 §2.2：客户端展开模板，不硬拼地址）。
 * 这样 mock 与真实代理各自 advertise 什么形状就用什么形状，两边不用对齐细节。
 */
export function setBlobTemplates(session?: { uploadUrl?: string; downloadUrl?: string } | null) {
  uploadTpl = session?.uploadUrl?.trim() || DEFAULT_UPLOAD_TPL
  downloadTpl = session?.downloadUrl?.trim() || DEFAULT_DOWNLOAD_TPL
}

/** 展开 {占位符}；值逐个百分号编码，未提供的占位符原样留着让调用点发现 */
function expand(tpl: string, vals: Record<string, string>): string {
  return tpl.replace(/\{(\w+)\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(vals, key) ? encodeURIComponent(vals[key]) : whole,
  )
}

/** 去掉 API_BASE 前缀，交给带 baseURL 的 axios，避免 /api/v1/api/v1/（判据是 pathname，见 ./paths.ts） */
function toApiPath(url: string): string {
  return stripApiBase(url, API_BASE)
}

/** 裸 body 上传；type/name 作为 query 提供给代理做校验与转发 */
export function uploadBlob(accountId: Id, body: Blob | File, type?: string, name?: string) {
  const mime = type ?? (body instanceof File ? body.type || 'application/octet-stream' : 'application/octet-stream')
  const file = body instanceof File ? body : new Blob([body], { type: mime })
  const path = toApiPath(expand(uploadTpl, { accountId: String(accountId) }))
  const query = new URLSearchParams({ type: mime, name: name ?? (body instanceof File ? body.name : 'attachment') }).toString()
  return api.post<BlobRef>(`${path}?${query}`, file, { headers: { 'Content-Type': mime }, timeout: BLOB_TIMEOUT })
}

/**
 * 取二进制必须走 axios：NexAdmin 的登录凭据在 localStorage 里由拦截器加 `Authorization` 头，
 * 浏览器导航（`<a href>` / `<img src>`）**带不上这个头**，直接指到代理只会 401。
 *
 * 另外 sandbox iframe（无 allow-same-origin）是独立源，父页面造的 `blob:` URL 在里面取不到，
 * 所以内联图片转成 `data:` URL 塞进 srcdoc，附件下载才用 object URL。
 */
async function fetchBlobRaw(accountId: Id, blob: { blobId: Id; type?: string; name?: string | null }): Promise<Blob | null> {
  const full = expand(downloadTpl, {
    accountId: String(accountId),
    blobId: String(blob.blobId),
    type: blob.type || 'application/octet-stream',
    name: blob.name || String(blob.blobId),
  })
  const data = await api.get<unknown>(toApiPath(full), undefined, { responseType: 'blob', silent: true, timeout: BLOB_TIMEOUT })
  // mock 适配器返回的是 JSON 对象，不是 Blob —— 调用点自己降级成占位
  return data instanceof Blob ? data : null
}

/** 附件下载用的 object URL；用完必须 revokeObjectUrl */
export async function attachmentObjectUrl(accountId: Id, blob: { blobId: Id; type?: string; name?: string | null }): Promise<string | null> {
  const raw = await fetchBlobRaw(accountId, blob)
  if (!raw) return null
  return URL.createObjectURL(raw)
}

export function revokeObjectUrl(url: string | null): void {
  if (url && url.startsWith('blob:')) URL.revokeObjectURL(url)
}

/**
 * 取正文部件的文本。
 *
 * 为什么必须走下载：实测（正常模式 Stalwart 0.16.26）`Email/get` 的 `bodyValues`
 * **永远是空 map**——`fetchBodyValues:true` 配 1MB 上限、不给 properties 走默认属性集、
 * 显式只请求 `textBody+bodyValues`，三种取法都拿不到值；而 `textBody`/`htmlBody` 的每个
 * 部件都带**真 blobId**，`download` 它就是那段正文本体。所以这一条是阅读区与引用块
 * 唯一的正文通路，`bodyValues` 只能当兼容别的服务器的兜底，不能当主路。
 */
export async function bodyPartText(
  accountId: Id,
  part: { blobId: Id; type?: string | null; name?: string | null; charset?: string | null },
): Promise<string> {
  // 部件的 name 用 partId 兜底：代理侧只做转发，名字不参与寻址，但不能给空串。
  const raw = await fetchBlobRaw(accountId, {
    blobId: part.blobId,
    type: part.type || 'text/plain',
    name: part.name || (part as { partId?: string | null }).partId || 'body',
  })
  if (!raw) return ''
  return decodeBodyBytes(new Uint8Array(await raw.arrayBuffer()), part.charset)
}

/**
 * 按部件自己声明的 charset 解码。
 *
 * `Blob.text()` 只会按 UTF-8 解，中文企业信里 GB18030/GBK 的正文会整段变成替换字符——
 * 那不是显示问题而是数据丢失。浏览器不认的标签（或没声明）退回 UTF-8，
 * 宁可解错编码也不能把正文吞成空串。
 */
function decodeBodyBytes(bytes: Uint8Array, charset?: string | null): string {
  const label = (charset ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase()
  if (!label || label === 'utf-8' || label === 'utf8') {
    try {
      return new TextDecoder('utf-8').decode(bytes)
    } catch {
      return ''
    }
  }
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** 内联图上限：srcdoc 是字符串，过大图片会把 iframe 文档撑爆 */
const MAX_INLINE_DATA_BYTES = 2 * 1024 * 1024

/** 内联图片的 data: URL；超限或 mock 下返回 null（渲染成占位，不静默吞掉） */
export async function inlineImageDataUrl(accountId: Id, blob: { blobId: Id; type?: string; name?: string | null }): Promise<string | null> {
  const raw = await fetchBlobRaw(accountId, blob)
  if (!raw || raw.size > MAX_INLINE_DATA_BYTES) return null
  return new Promise<string | null>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(raw)
  })
}

/* ------------------------------------------------------------------ */
/* 收件人补全（走邮箱台账，不走后台用户表；内部自用，不实现 JMAP Contacts） */
/* ------------------------------------------------------------------ */

/** GET /mail/recipients 的一条目录项（后端 internal/modules/mailaccount 的 Recipient） */
export interface Recipient {
  email: string
  displayName: string
}

/**
 * GET /mail/recipients?keyword= —— 本租户内已开通、已启用的邮箱地址。
 * 刻意不用后台的 GET /users：那条要 user:list 权限，「能把邮件发给同事」不该以
 * 「能翻后台用户表」为前提，而且它回的是用户行（含 id、用户名），邮箱侧用不上。
 */
export async function searchRecipients(keyword: string, limit = 8) {
  // 收件人补全同时查邮箱台账与本地企业通讯录；通讯录接口失败不能把同事补全一起拖死。
  const [directory, contacts] = await Promise.all([
    api.get<Recipient[]>('/mail/recipients', { keyword, limit }),
    api.get<MailContact[]>('/mail/contacts', { keyword, limit }).catch(() => [] as MailContact[]),
  ])
  const out = [...(directory ?? [])]
  const seen = new Set(out.map((r) => (r.email ?? '').toLowerCase()))
  for (const c of contacts ?? []) {
    const email = (c.email ?? '').trim()
    if (!email || seen.has(email.toLowerCase())) continue
    seen.add(email.toLowerCase())
    out.push({ email, displayName: c.name || c.company || '' })
  }
  return out
}

/* ------------------------------- 企业通讯录 ------------------------------- */

export interface MailContact {
  id: string
  name: string
  email: string
  phone: string
  company: string
  notes: string
  shared: boolean
  /** 仅创建者可改/删；共享联系人对其他同事只读 */
  mine: boolean
}

export interface MailContactInput {
  name: string
  email: string
  phone: string
  company: string
  notes: string
  shared: boolean
}

export function listContacts(keyword = '', limit = 50): Promise<MailContact[]> {
  return api.get<MailContact[]>('/mail/contacts', { keyword: keyword || undefined, limit })
}

export function createContact(input: MailContactInput): Promise<MailContact> {
  return api.post<MailContact>('/mail/contacts', input)
}

export function updateContact(id: Id, input: MailContactInput): Promise<unknown> {
  return api.put(`/mail/contacts/${encodeURIComponent(String(id))}`, input)
}

export function deleteContact(id: Id): Promise<unknown> {
  return api.del(`/mail/contacts/${encodeURIComponent(String(id))}`)
}

/* ------------------------------------------------------------------ */
/* 域体检（POST /maildomains/:id/check）                               */
/* ------------------------------------------------------------------ */

/**
 * 单项形状的唯一权威定义在 ../maildomain/api.ts（接口 POST /maildomains/:id/check 属于域名资源，
 * 后端对应 internal/mail/dnscheck.Item：found 是布尔，实际记录在 records 里）。
 * 这里只别名再导出，避免同一个结构在前端有两份会各自漂移的镜像。
 */
export type {
  MaildomainCheckItem as DomainCheckItem,
  MaildomainCheckResponse as DomainCheckResponse,
}

export interface MaildomainBrief {
  id: string
  domain: string
  /** 上次体检时间与落库结果（GET /maildomains 回的是完整 View，之前这里只声明了两个字段） */
  checkedAt?: string | null
  checkResult?: string
}

export function useMaildomainOptions(enabled = true) {
  return useQuery({
    queryKey: ['mail', 'maildomain-options'],
    enabled,
    queryFn: () => api.get<Page<MaildomainBrief>>('/maildomains', { page: 1, pageSize: 200 }),
    staleTime: 60_000,
  })
}

export function checkMaildomain(id: string) {
  return api.post<MaildomainCheckResponse>(`/maildomains/${id}/check`, {})
}

export { checkItemPassed, checkItemRecords } from '../maildomain/api'

/* ------------------------------------------------------------------ */
/* 展示用工具（纯函数，多处复用）                                        */
/* ------------------------------------------------------------------ */

export function displayNameOf(addr: EmailAddress | null | undefined, fallback = ''): string {
  if (!addr) return fallback
  const name = (addr.name ?? '').trim()
  const email = (addr.email ?? '').trim()
  if (name && email) return `${name} <${email}>`
  return name || email || fallback
}

export function addressesText(list: EmailAddress[] | undefined, fallback = ''): string {
  const arr = (list ?? []).map((a) => displayNameOf(a, fallback)).filter(Boolean)
  return arr.join(', ')
}

const ROLE_KEYS: Record<string, string> = {
  inbox: 'mail.role.inbox',
  sent: 'mail.role.sent',
  drafts: 'mail.role.drafts',
  trash: 'mail.role.trash',
  junk: 'mail.role.junk',
  archive: 'mail.role.archive',
  all: 'mail.role.all',
}

export function roleKeyOfMailbox(mb: Mailbox): string | null {
  const role = (mb.role ?? '').toLowerCase()
  return role && ROLE_KEYS[role] ? ROLE_KEYS[role] : null
}

/** 邮件关键字标签、未读/标星判定与列表摘要在 keywords.ts（纯函数，能被 node --test 跑到） */
export { applyKeywords, chooseMailAccount, createdIdOf, dataPlaneFailureText, deliverySummary, exceedsAttachmentLimit, firstUsableAccount, hasKeyword, isFlagged, isUnread, keywordsLabel, KW_SEEN, reasonKey, sessionHasCapability, setWriteFailed, snippetFrom, vacationSetOutcome, type DataPlaneErrorLike, type DeliveryEntry, type SetLike } from './keywords'

export function formatBytes(n: number | undefined | null): string {
  if (!n || n < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

/** 列表用紧凑时间：今天只显示时分，今年显示月日，跨年显示完整日期 */
export function formatReceivedAt(iso: string | undefined, locale = 'zh-CN'): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(d)
  }
  if (d.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit' }).format(d)
  }
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

export function formatFullDate(iso: string | null | undefined, locale = 'zh-CN'): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d)
}

/** DateTimePicker 输出 ISO(UTC)，JMAP 的 date-time 直接用 ISO 即可 */
export function toJmapDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d.toISOString()
}

/* ------------------------------- 定时发送 ------------------------------- */

export interface ScheduledSend {
  id: string
  subject: string
  /** RFC3339（UTC） */
  sendAt: string
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'canceled'
  draftEmailId: string
  error?: string
}

export interface ScheduledSendInput {
  accountId: Id
  draftEmailId: Id
  identityId: Id
  sentMailboxId?: Id | null
  subject: string
  /** RFC3339（UTC） */
  sendAt: string
}

export function listScheduledSends(): Promise<ScheduledSend[]> {
  return api.get<ScheduledSend[]>('/mail/scheduled')
}

export function createScheduledSend(input: ScheduledSendInput): Promise<ScheduledSend> {
  return api.post<ScheduledSend>('/mail/scheduled', input)
}

export function cancelScheduledSend(id: Id): Promise<unknown> {
  return api.del(`/mail/scheduled/${encodeURIComponent(String(id))}`)
}

/* ------------------------------- 稍后处理 ------------------------------- */

export interface SnoozeTask {
  id: string
  subject: string
  /** RFC3339（UTC） */
  wakeAt: string
  status: 'pending' | 'sending' | 'done' | 'failed' | 'canceled'
  emailId: string
  error?: string
}

export interface SnoozeItem {
  emailId: Id
  subject: string
}

export function createSnooze(accountId: Id, items: SnoozeItem[], wakeAt: string): Promise<SnoozeTask[]> {
  return api.post<SnoozeTask[]>('/mail/snooze', { accountId, items, wakeAt })
}

export function listSnoozes(): Promise<SnoozeTask[]> {
  return api.get<SnoozeTask[]>('/mail/snooze')
}

export function cancelSnooze(id: Id): Promise<unknown> {
  return api.del(`/mail/snooze/${encodeURIComponent(String(id))}`)
}
