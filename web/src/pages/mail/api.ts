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
}

export interface BodyValue {
  partId: string
  /** RFC 8621 的 bodyValues 值是 { partId, value } 对象，不是裸字符串 */
  value: string
  charset?: string
}

export interface Email {
  id: Id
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
  /** 列表摘要：JMAP 服务端截断的纯文本（没有就不显示，不前端截正文） */
  preview?: string | null
  receivedAt?: string
  sentAt?: string
  size?: number
  keywords?: Keywords
  bodyStructure?: EmailBodyPart
  textBody?: EmailBodyPart[]
  htmlBody?: EmailBodyPart[]
  attachments?: EmailBodyPart[]
  bodyValues?: Record<string, BodyValue>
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
  signature?: string | null
  htmlSignature?: boolean | string | null
  [extra: string]: unknown
}

/** RFC 8621 §4.1 Email/query/filterCondition（只列一期用到的） */
export interface EmailFilter {
  inMailbox?: Id | null
  inMailboxOtherThan?: Id[] | null
  inThread?: Id | null
  unseen?: boolean | null
  flagged?: boolean | null
  attached?: boolean | null
  hasAttachment?: boolean | null
  from?: string | null
  to?: string | null
  subject?: string | null
  body?: string | null
  text?: string | null
  after?: string | null
  before?: string | null
  [extra: string]: unknown
}

export interface MailboxFilter {
  name?: string | null
  role?: string | null
  parentId?: Id | null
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

/** GET /mail/accounts —— 本用户名下邮箱 */
export interface MailAccountItem {
  id: string
  email: string
  accountId: string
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

export function useJmapSession(enabled = true) {
  return useQuery({
    queryKey: ['mail', 'session'],
    enabled,
    // session 指向本站代理地址，不含任何 Stalwart 凭据，可长时间复用
    staleTime: 5 * 60_000,
    queryFn: () => api.get<JmapSession>('/mail/session'),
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

/** 去掉 API_BASE 前缀，交给带 baseURL 的 axios，避免 /api/v1/api/v1/ */
function toApiPath(url: string): string {
  return url.startsWith(API_BASE) ? url.slice(API_BASE.length) || '/' : url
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
/* 后台用户检索（收件人补全；内部自用，不实现 JMAP Contacts）              */
/* ------------------------------------------------------------------ */

export interface DirectoryUser {
  id: string
  username?: string
  nickname?: string
  email?: string
  [extra: string]: unknown
}

/** GET /users?keyword= —— 复用后台用户列表的分页契约 */
export function searchDirectoryUsers(keyword: string, pageSize = 8) {
  return api.get<Page<DirectoryUser>>('/users', { keyword, page: 1, pageSize })
}

/* ------------------------------------------------------------------ */
/* 域体检（POST /maildomains/:id/check）                               */
/* ------------------------------------------------------------------ */

/**
 * 与后端 internal/mail/dnscheck.Item 一一对应（唯一权威形状）：
 * found 是**布尔**，实际记录在 records 里。
 * 早先这里把 found 当成字符串并对它调 .trim()，接真后端会直接 TypeError。
 */
export interface DomainCheckItem {
  /** MX / SPF / DKIM / DMARC / MTA-STS / TLSRPT / PTR */
  kind: string
  host: string
  /** 期望的记录形状，例如 "TXT: v=DKIM1; k=rsa; p=..." */
  expect: string
  found: boolean
  records: string[]
  /** 缺哪条 / 该填什么值 */
  hint: string
}

export interface DomainCheckResponse {
  items: DomainCheckItem[]
}

export interface MaildomainBrief {
  id: string
  domain: string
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
  return api.post<DomainCheckResponse>(`/maildomains/${id}/check`, {})
}

/** 体检项是否通过：只看后端的 found */
export function checkItemPassed(item: DomainCheckItem): boolean {
  return item.found === true
}

/** 体检项查到的记录（去掉空串），用于逐项展开显示 */
export function checkItemRecords(item: DomainCheckItem): string[] {
  return (item.records ?? []).filter((x) => x.trim() !== '')
}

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

export function isUnread(email: Email | undefined): boolean {
  return !!email && email.keywords?.['\\Seen'] !== true
}

export function isFlagged(email: Email | undefined): boolean {
  return !!email && email.keywords?.['\\Flagged'] === true
}

/** 邮件关键字标签：标星 / 已回复 / 已转发 / 垃圾 */
export function keywordsLabel(keywords: Keywords | undefined, t: (key: string) => string): string[] {
  const out: string[] = []
  if (!keywords) return out
  if (keywords['\Flagged']) out.push(t('mail.tag.flagged'))
  if (keywords['\Answered']) out.push(t('mail.tag.answered'))
  if (keywords['\Forwarded']) out.push(t('mail.tag.forwarded'))
  if (keywords['$junk']) out.push(t('mail.tag.junk'))
  return out
}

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
