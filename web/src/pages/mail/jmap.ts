/**
 * JMAP 传输层薄封装。
 *
 * 设计要点（与本项目的代理契约对齐）：
 * · 浏览器不持有任何 Stalwart 凭据：所有请求都打本站 `/api/v1/mail/*`，
 *   会话由 framework 的 axios 拦截器注入（NexAdmin 的 Authorization / cookie），
 *   这里**不设置**任何 JMAP 服务端凭据头。
 * · session 从 `GET /mail/session` 取，apiUrl / uploadUrl / downloadUrl 都是代理改写后的地址，
 *   本模块只把它换算成 axios 的相对路径（baseURL 已经是 /api/v1）。
 * · 一期没有推送（session 不含 eventSourceUrl），刷新靠 `Email/changes` + `Mailbox/changes` 轮询。
 *
 * 关于 jmap-jam：本模块用它的 `Methods` / `Requests` 类型约束方法名与参数（写错方法名、
 * 少写 accountId 在编译期就报错），并沿用它的 capability urn 映射与 `$ref` 结果引用格式。
 * 真正的 HTTP 没有用 JamClient 自带的 fetch，而是走 framework 的 axios —— 原因是
 * ① 项目的 mock 层是 axios adapter（不接后端要能跑通），② token 刷新只在 axios 拦截器里。
 */
import type { Methods, Requests } from 'jmap-jam'
import { ApiError, http } from '@/framework/request/http'
import { bodyPartText, createdIdOf, setBlobTemplates, setWriteFailed, vacationSetOutcome } from './api'
import { resolveBodyTexts, type BodyTexts } from './bodies'
import { destroyOutcome } from './keywords'
import { changesArgs } from './changes'
import { stripApiBase } from './paths'
import { collectPagedIds } from './paging'
import type {
  CallResult,
  DeliveryEntry,
  Email,
  EmailFilter,
  Id,
  Identity,
  JmapRequest,
  JmapResponse,
  JmapSession,
  Mailbox,
  MethodCall,
  ProblemDetails,
  Thread,
  VacationResponse,
} from './api'
import { buildDraftCreate, draftRebuildSet, REBUILD_ALIAS, type DraftPayload } from './draft'

/* ------------------------------------------------------------------ */
/* capability 映射（与 jmap-jam 内置一致）                              */
/* ------------------------------------------------------------------ */

export const CAP_CORE = 'urn:ietf:params:jmap:core'
export const CAP_MAIL = 'urn:ietf:params:jmap:mail'
export const CAP_SUBMISSION = 'urn:ietf:params:jmap:submission'
export const CAP_VACATION = 'urn:ietf:params:jmap:vacationresponse'
export const CAP_CALENDARS = 'urn:ietf:params:jmap:calendars'
export const CAP_CONTACTS = 'urn:ietf:params:jmap:contacts'

const METHOD_CAP: Record<string, string> = {
  Calendar: CAP_CALENDARS,
  CalendarEvent: CAP_CALENDARS,
  AddressBook: CAP_CONTACTS,
  ContactCard: CAP_CONTACTS,
  Core: CAP_CORE,
  Blob: CAP_CORE,
  PushSubscription: CAP_CORE,
  Mailbox: CAP_MAIL,
  Thread: CAP_MAIL,
  Email: CAP_MAIL,
  SearchSnippet: CAP_MAIL,
  Identity: CAP_SUBMISSION,
  EmailSubmission: CAP_SUBMISSION,
  VacationResponse: CAP_VACATION,
}

function usingFor(methods: string[]): string[] {
  const set = new Set<string>([CAP_CORE])
  for (const m of methods) {
    const entity = m.split('/')[0]
    const cap = METHOD_CAP[entity]
    if (cap) set.add(cap)
  }
  return [...set]
}

/* ------------------------------------------------------------------ */
/* session                                                             */
/* ------------------------------------------------------------------ */

const API_BASE = import.meta.env.VITE_API_BASE || '/api/v1'

/**
 * 代理返回的 apiUrl 可能带 /api/v1 前缀，也可能已经带站点 origin；统一换算成 axios 可用的相对路径。
 * 判据是 **baseURL 的 pathname**（见 ./paths.ts）——按原始字符串比会在 baseURL 写成绝对地址时失效，
 * 拼出 `/api/v1/api/v1/mail/jmap` 然后 404，而界面只表现成"读不到邮箱"。
 */
export function toRequestPath(url: string | undefined, fallback: string): string {
  if (!url) return fallback
  return stripApiBase(url, API_BASE)
}

let sessionCache: JmapSession | null = null
let sessionPromise: Promise<JmapSession> | null = null

/** 取 session（带并发去重缓存）；失败时清缓存让下次重试 */
export function loadSession(force = false): Promise<JmapSession> {
  if (sessionCache && !force) return Promise.resolve(sessionCache)
  sessionPromise ??= http
    .get<JmapSession>('/mail/session')
    .then((res) => {
      sessionCache = res.data
      // blob 取址只认 session 自报的模板，不硬拼路径
      setBlobTemplates(res.data)
      return res.data
    })
    .finally(() => {
      sessionPromise = null
    })
  return sessionPromise
}

async function jmapPath(): Promise<string> {
  const s = await loadSession()
  return toRequestPath(s.apiUrl, '/mail/jmap')
}

/* ------------------------------------------------------------------ */
/* 引用（creation-id / $ref）                                          */
/* ------------------------------------------------------------------ */

/** 同一批次里前一个 create 调用产生的 id，写作 `#localId` */
export function creationRef(localId: string): string {
  return `#${localId}`
}

export interface ResultRef {
  name: string
  resultOf: string
  path: string[]
}

/**
 * 结果引用：把「另一个方法调用返回值里的某个位置」塞进本次参数。
 * 与 jmap-jam 的 `$ref()` 产出同构（键为 `#属性名`，值为 { name, resultOf, path }）。
 */
export function ref(name: string, resultOf: string, path: string[]): ResultRef {
  return { name, resultOf, path }
}

/* ------------------------------------------------------------------ */
/* 批处理                                                              */
/* ------------------------------------------------------------------ */

export interface CallSpec<M extends Methods = Methods> {
  callId: string
  method: M
  args: Requests[M] | Record<string, unknown>
}

export interface JmapBatchResult {
  response: JmapResponse
  byCallId: Record<string, CallResult>
  /** 批次里任意一个调用返回 problem 时收集（HTTP 仍是 200） */
  problems: ProblemDetails[]
}

function isProblem(value: unknown): value is ProblemDetails {
  return !!value && typeof value === 'object' && 'type' in (value as Record<string, unknown>)
}

function toCallResult(entry: JmapResponse['methodResponses'][number]): CallResult {
  const [method, result, callId] = entry
  if (isProblem(result)) return { callId, method, ok: false, data: null, problem: result }
  return { callId, method, ok: true, data: result as Record<string, unknown>, problem: null }
}

/**
 * 发一批 JMAP 方法调用。
 * 代理层是原样转发：请求体 `{using, methodCalls}`，响应体是原样 JMAP 响应
 * （经 framework 拦截器时，若被 `{code,data}` 包了一层也已解包）。
 */
export async function call(calls: CallSpec[] | MethodCall[], opts?: { signal?: AbortSignal }): Promise<JmapBatchResult> {
  const list: MethodCall[] = (calls as CallSpec[]).map((c) =>
    'method' in c ? [c.method, c.args as Record<string, unknown>, c.callId] : c,
  )
  if (list.length === 0) {
    return { response: { methodResponses: [] }, byCallId: {}, problems: [] }
  }
  const body: JmapRequest = { using: usingFor(list.map((c) => c[0])), methodCalls: list }
  const path = await jmapPath()
  const res = await http.post<JmapResponse>(path, body, {
    signal: opts?.signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    // JMAP 的 problem 与 403 都在页面里就地提示，不让全局 toast 重复刷屏
    silent: true,
  })
  const data = (res.data ?? {}) as JmapResponse
  const methodResponses = Array.isArray(data.methodResponses) ? data.methodResponses : []
  const byCallId: Record<string, CallResult> = {}
  const problems: ProblemDetails[] = []
  for (const entry of methodResponses) {
    const r = toCallResult(entry)
    byCallId[r.callId] = r
    if (!r.ok && r.problem) problems.push(r.problem)
  }
  return { response: { ...data, methodResponses }, byCallId, problems }
}

/** 单调用便捷写法：只要第一个结果，problem 直接抛错 */
export async function callOne<T = Record<string, unknown>>(
  accountId: Id,
  method: Methods,
  args: Record<string, unknown>,
  opts?: { signal?: AbortSignal },
): Promise<T> {
  const res = await call([{ callId: 'c1', method, args: { accountId, ...args } }], opts)
  const r = res.byCallId.c1
  if (!r || !r.ok) throw new ApiError(500, r?.problem?.type ?? 'jmap/problem', r?.problem?.status)
  return (r.data ?? {}) as T
}

/* ------------------------------------------------------------------ */
/* 常用方法封装（都带上 accountId，代理会校验归属）                        */
/* ------------------------------------------------------------------ */

const MAILBOX_PROPS = ['id', 'name', 'parentId', 'role', 'sortOrder', 'totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads', 'myRights', 'isSubscribed'] as const
/**
 * 列表行的属性集合。
 *
 * 摘要只要 `preview`：实测（正常模式 Stalwart 0.16.26）默认属性集就回这个键，值是正文前缀
 * 纯文本，所以列表**不再请求正文部件**。原先这里带着 `textBody/htmlBody/bodyValues` 并显式
 * 限 `maxBodyValueBytes`，理由是「实测 preview 不返回」——那台实例是 bootstrap 中的坏实例
 * （`Email/query` 一律 serverUnavailable），观测不成立；而 `bodyValues` 在 Stalwart 上
 * 恒为空 map，等于付了一页正文请求却什么摘要都拿不到。
 * 阅读区的正文走另一条路：按部件 blobId 下载，见 ./bodies.ts 与 api.ts 的 `bodyPartText`。
 */
const EMAIL_LIST_PROPS = [
  'id', 'threadId', 'subject', 'from', 'to', 'receivedAt', 'sentAt', 'size', 'keywords', 'mailboxIds', 'preview',
] as const
const EMAIL_READ_PROPS = [
  'id', 'blobId', 'threadId', 'mailboxIds', 'messageId', 'inReplyTo', 'references',
  'from', 'to', 'cc', 'bcc', 'sender', 'replyTo', 'subject', 'receivedAt', 'sentAt',
  'size', 'keywords', 'bodyStructure', 'textBody', 'htmlBody', 'attachments', 'bodyValues', 'headers',
] as const

export async function getMailboxes(accountId: Id, opts?: { signal?: AbortSignal }): Promise<Mailbox[]> {
  const res = await callOne<{ list: Mailbox[] }>(accountId, 'Mailbox/get', { properties: [...MAILBOX_PROPS] }, opts)
  return res.list ?? []
}

export interface EmailQueryPage {
  ids: Id[]
  total: number
  queryState: string
  /** 轮询时用来增量更新的 sinceId */
  position: number
}

/** Email/query：limit + position 分页 */
export async function queryEmails(
  accountId: Id,
  filter: EmailFilter,
  page: { position: number; limit: number },
  opts?: { sort?: Array<{ property: string; isDescending?: boolean; collation?: string }>; collapseThreads?: boolean; signal?: AbortSignal },
): Promise<EmailQueryPage> {
  const res = await callOne<{ ids: Id[]; total: number | null; queryState: string; position: number | string }>(
    accountId,
    'Email/query',
    {
      filter,
      // 实测：Stalwart 的 position 是 i32，按 RFC 8620 发字符串会整条方法直接
      // `invalidArguments: invalid type: string "0", expected i32`——列表页一片空白就是这么来的。
      position: page.position,
      limit: page.limit,
      collapseThreads: opts?.collapseThreads ?? true,
      sort: opts?.sort ?? [{ property: 'receivedAt', isDescending: true }],
      // 同理：calculateTotal 要布尔，发规范里的枚举字符串 "total" 会被拒。
      calculateTotal: true,
    },
    opts,
  )
  return {
    ids: res.ids ?? [],
    total: res.total ?? (res.ids ?? []).length,
    queryState: res.queryState ?? '',
    position: Number(res.position ?? page.position) || 0,
  }
}

export async function getEmails(
  accountId: Id,
  ids: Id[],
  opts?: { properties?: readonly string[]; fetchBodyValues?: boolean; signal?: AbortSignal; maxBodyValueBytes?: number },
): Promise<Email[]> {
  if (ids.length === 0) return []
  const res = await callOne<{ list: Email[]; notFound: Id[] | null; state: string }>(
    accountId,
    'Email/get',
    {
      ids,
      properties: [...(opts?.properties ?? EMAIL_READ_PROPS)],
      fetchBodyValues: opts?.fetchBodyValues !== false,
      // 以前这里默认 0，而 0 的语义是「每个正文部件最多回 0 字节」——等于一边要求带正文、
      // 一边把正文清空。
      // 但要清楚它换来的东西在 Stalwart 上并不存在：实测 `bodyValues` 恒为空 map
      // （`fetchBodyValues:true` + 1MB 上限、默认属性集、只请求 textBody+bodyValues 三种取法皆然），
      // 正文只在 `textBody`/`htmlBody` 各部件的 `blobId` 里，得逐个下载（./bodies.ts）。
      // 这两个参数留着只为兼容会给值的服务器与 mock，读者用的仍是 2MB 上限：
      // 一旦退回 0，任何按规范实现的服务器都会把正文清空。
      maxBodyValueBytes: opts?.maxBodyValueBytes ?? 2 << 20,
    },
    opts,
  )
  return res.list ?? []
}

export const EMAIL_LIST_PROPERTIES = EMAIL_LIST_PROPS

/**
 * 取一封邮件的正文（阅读区与引用块的唯一入口）。
 *
 * 为什么不是 `email.bodyValues` 直接给：实测正常模式的 Stalwart `bodyValues` 恒为空 map，
 * 正文只在 `textBody`/`htmlBody` 各部件的 `blobId` 里，得逐个下载（选择顺序与容错在 ./bodies.ts）。
 * 传进来的对象可能来自列表（列表属性集里没有正文部件），那就先补齐再取。
 */
export async function fetchEmailBody(accountId: Id, email: Email, opts?: { signal?: AbortSignal }): Promise<BodyTexts> {
  let source = email
  const hasBody =
    (source.textBody?.length ?? 0) > 0 ||
    (source.htmlBody?.length ?? 0) > 0 ||
    Object.keys(source.bodyValues ?? {}).length > 0
  if (!hasBody && source.id) {
    const [full] = await getEmails(accountId, [source.id], opts)
    if (full) source = full
  }
  return resolveBodyTexts(source, (part) => bodyPartText(accountId, part))
}

/** Thread/get：只给扁平 emailIds（按 receivedAt 排序），建树在 ./threads.ts */
export async function getThreads(accountId: Id, ids: Id[], opts?: { signal?: AbortSignal }): Promise<Thread[]> {
  if (ids.length === 0) return []
  const res = await callOne<{ list: Thread[]; notFound: Id[] | null }>(accountId, 'Thread/get', { ids }, opts)
  return res.list ?? []
}

/* ---------------------------------- 写操作 ---------------------------------- */

export interface SetResponseLike {
  accountId?: Id
  oldState?: string | null
  newState?: string
  created?: Record<string, unknown> | null
  updated?: Record<string, unknown> | null
  destroyed?: Id[] | null
  notCreated?: Record<string, ProblemDetails> | null
  notUpdated?: Record<string, ProblemDetails> | null
  notDestroyed?: Record<string, ProblemDetails> | null
}

/** 改关键字（已读 / 标星）：Email/set.update。
 *
 * `byId` 的值必须是**每封邮件的最终完整关键字表**（用 keywords.ts 的 `applyKeywords` 算），
 * 不能只发改动的那一个键：实测 Stalwart 对 keywords 是整体替换，发半张表会把标星/已回复抹掉。
 * 成功形态是 `updated:{<id>:null}`（键在就算成功，值是 null）。
 */
export async function setEmailKeywords(
  accountId: Id,
  byId: Record<Id, Record<string, boolean>>,
  oldState?: string | null,
): Promise<SetResponseLike> {
  const ids = Object.keys(byId)
  if (ids.length === 0) return {}
  const update: Record<string, Record<string, unknown>> = {}
  for (const id of ids) update[id] = { keywords: byId[id] }
  return callOne<SetResponseLike>(accountId, 'Email/set', { update, ...(oldState ? { ifInState: oldState } : {}) })
}

export type KeywordsPatch = { [k: string]: boolean | null }

export function seenPatch(seen: boolean): KeywordsPatch {
  return { '\\Seen': seen }
}

export function flaggedPatch(flagged: boolean): KeywordsPatch {
  return { '\\Flagged': flagged }
}

/**
 * 移动到某文件夹：只能用 `Email/set` 改 `mailboxIds`。
 *
 * 实测（0.16.26）把移动写成 `Mailbox/set` 的 `updateEmails` 有三种，全都不行：
 *  - 顶层 `updateEmails:{...}`：服务器**照旧返回 ok 且 oldState==newState，一封都没动**——
 *    客户端「没抛错」就等于「没移动」，是最坏的一种失败；
 *  - `update:{<邮箱>: {updateEmails:[...]}}`：`notUpdated` 报 `invalidProperties/updateEmails`
 *    （这串语义是「该邮箱的信恰好是这些」，不是「把这几封挪进来」）；
 *  - `update:{<邮箱>: {addEmails:[...]}}`：同样 `invalidProperties/addEmails`。
 * 而 `Email/set` 的 `mailboxIds` 也是整体替换：给 `{<目标>:true}` 就等于从其它邮箱移出，
 * 实测 `updated:{<id>:null}` 且信件真的落在目标邮箱。失败照样躺在按**邮件 id** 键的
 * `notUpdated` 里，所以判定口径和改关键字共用一条。
 */
export async function moveEmails(accountId: Id, ids: Id[], toMailboxId: Id): Promise<SetResponseLike> {
  if (ids.length === 0) return {}
  const update: Record<string, Record<string, unknown>> = {}
  for (const id of ids) update[id] = { mailboxIds: { [toMailboxId]: true } }
  return callOne<SetResponseLike>(accountId, 'Email/set', { update })
}

/** 撤销移动：把每封邮件恢复成移动前的 mailboxIds 原样（整体替换语义，实测） */
export async function setEmailMailboxes(
  accountId: Id,
  byId: Record<Id, Record<Id, boolean>>,
): Promise<SetResponseLike> {
  const ids = Object.keys(byId)
  if (ids.length === 0) return {}
  const update: Record<string, Record<string, unknown>> = {}
  for (const id of ids) update[id] = { mailboxIds: byId[id] }
  return callOne<SetResponseLike>(accountId, 'Email/set', { update })
}

export async function destroyEmails(accountId: Id, ids: Id[]): Promise<SetResponseLike> {
  if (ids.length === 0) return {}
  return callOne<SetResponseLike>(accountId, 'Email/set', { destroy: ids })
}

/* ---------------------------------- 文件夹（二期，实测形状） ---------------------------------- */

/**
 * `Mailbox/set` 的三个写操作。形状全部按 2026-10-19 实测：
 * · create 认 `{name, parentId, role:null, sortOrder}`，`parentId` 可以是同批 `#别名` 或真邮箱 id；
 *   成功回 `created:{别名:{id}}`（和 Email/set 一样是**对象**，不是字符串）。
 * · update 改 `name`/`role` 都真生效（`updated:{id:null}` 就是成功形态）。
 * · destroy 成功回 `destroyed:[id,…]`（数组），被拒的躺在按**邮箱 id** 键的 `notDestroyed` 里，
 *   有子级时是 `{type:"mailboxHasChild"}` —— 而且同批里先删掉的子级救不了父级，必须一轮一层
 *   （分轮逻辑在 ./folders.ts 的 `destroyRounds`，那边有闸）。
 * 判定一律按「目标 id 有没有出现在成功键里」，绝不写成「await 没抛错就算成功」。
 */
export async function createMailbox(
  accountId: Id,
  p: { name: string; parentId?: Id | null; sortOrder?: number },
): Promise<{ ok: boolean; id?: string; reason?: string }> {
  const create: Record<string, unknown> = { name: p.name, role: null }
  if (p.parentId) create.parentId = p.parentId
  if (typeof p.sortOrder === 'number') create.sortOrder = p.sortOrder
  const res = await callOne<SetResponseLike>(accountId, 'Mailbox/set', { create: { new: create } })
  return createdIdOf(res, 'new')
}

export async function renameMailbox(accountId: Id, id: Id, name: string): Promise<{ ok: boolean; reason?: string }> {
  const res = await callOne<SetResponseLike>(accountId, 'Mailbox/set', { update: { [id]: { name } } })
  const bad = setWriteFailed(res, id, 'update')
  return bad.failed ? { ok: false, reason: bad.reason } : { ok: true }
}

export async function destroyMailboxes(
  accountId: Id,
  ids: Id[],
): Promise<{ destroyed: Id[]; failed: Array<{ id: Id; reason: string }> }> {
  if (ids.length === 0) return { destroyed: [], failed: [] }
  const res = await callOne<SetResponseLike>(accountId, 'Mailbox/set', { destroy: ids })
  // 判定统一交给 destroyOutcome：ok 但 destroyed 空（上游静默忽略）也算失败，别报"已删除"
  return destroyOutcome(res, ids)
}

/**
 * 扫一个邮箱里的全部邮件 id（删文件夹前要先清空：实测上游不允许删非空邮箱，`mailboxHasEmail`）。
 *
 * `inMailbox` 只认单个 id（给它数组是整批 HTTP 400 `notRequest`），所以子树要一个邮箱一次扫描。
 * 分页有上限：扫到顶就报 truncated，让界面说"没清干净"而不是假装删好了。
 */
const MAILBOX_SCAN_PAGE = 200
const MAILBOX_SCAN_MAX_PAGES = 25

export async function emailIdsInMailbox(accountId: Id, mailboxId: Id): Promise<{ ids: Id[]; truncated: boolean }> {
  // 分页循环本身抽到 ./paging.ts：那是唯一一条会批量销毁数据的路径，
  // 边界（整页、短页、触顶、重复 id、中途失败）用假分页器在 node 里穷举，别靠真机碰运气。
  return collectPagedIds(
    async (position, limit) => {
      const res = await callOne<{ ids: Id[] }>(accountId, 'Email/query', {
        filter: { inMailbox: mailboxId },
        position,
        limit,
        properties: ['id'],
        sort: null,
      })
      return res.ids ?? []
    },
    MAILBOX_SCAN_PAGE,
    MAILBOX_SCAN_MAX_PAGES,
  )
}

/* ---------------------------------- 草稿 / 发送 ---------------------------------- */

/* 草稿载荷组装在 ./draft.ts（纯模块，能被 node --test 跑到）。
   这里 re-export 是为了让既有的 `from './jmap'` 调用点不用一起改。 */
export { buildDraftCreate, draftRebuildSet, REBUILD_ALIAS, type DraftPayload } from './draft'

/**
 * 保存草稿：没有就 create，已经有了就**重建**（建新的 + 删旧的）。
 * 返回本轮之后应当被当作「这份草稿」的 emailId。
 * 乐观并发：传 ifInState（上次 newState），冲突时服务端返回方法级 stateMismatch。
 */
export async function saveDraft(
  accountId: Id,
  draft: { createId?: string; updateId?: string; payload: DraftPayload },
  ifInState?: string | null,
): Promise<{ res: SetResponseLike; emailId: Id | null; leftover: boolean }> {
  const body: Record<string, unknown> = {}
  if (draft.createId) body.create = { [draft.createId]: buildDraftCreate(draft.payload) }
  else if (draft.updateId) Object.assign(body, draftRebuildSet(draft.updateId, draft.payload))
  else throw new ApiError(500, 'jmap/set-failed', 500)
  if (ifInState) body.ifInState = ifInState
  const res = await callOne<SetResponseLike>(accountId, 'Email/set', body)
  // 方法 ok 不代表草稿写进去了：失败在 notCreated/notDestroyed 里。
  // 判不出来就返回成功，界面上会是「已保存」而草稿其实根本没落盘。
  // 两条路都以「能不能从 created 里抠出真 id」为准（createdIdOf 既查 notCreated/缺键也要 id）；
  // 「没抛错」不等于「写进去了」，判错一次就会在草稿箱里堆重复草稿。
  const alias = draft.createId ?? REBUILD_ALIAS
  const okCreate = createdIdOf(res, alias)
  if (!okCreate.ok) throw new ApiError(500, okCreate.reason ?? 'jmap/set-failed', 500)
  // 重建时旧的那封没删掉 ⇒ 草稿箱里多出一份。新 id 仍然必须采纳，否则下一次保存
  // 又拿旧 id 当「现有的那份」去销毁，越存越多。
  const nd = res.notDestroyed
  const leftover = !!(nd && Object.keys(nd).length > 0)
  return { res, emailId: okCreate.id ?? null, leftover }
}

/** created 值可能是 {id} 对象或直接是 id 字符串，两种都兼容 */
export function readCreatedId(value: unknown): Id | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const id = (value as Record<string, unknown>).id
    if (typeof id === 'string') return id
  }
  return null
}

/**
 * 读一封投递的投递状态。
 * 实测（正常模式 0.16.26）`EmailSubmission/get` 的 `deliveryStatus` 在提交后立刻就有值：
 * `{"<收件人>":{"delivered":"no","smtpReply":"550 5.1.2 Mailbox does not exist.","displayed":"unknown"}}`，
 * 说明 SMTP 真的跑了并把拒绝原文带了回来——「发出去了但没人收到」这件事本来是可以告诉用户的。
 */
export async function getSubmissionDelivery(
  accountId: Id,
  submissionId: Id,
  opts?: { signal?: AbortSignal },
): Promise<Record<string, DeliveryEntry>> {
  const res = await callOne<{ list: Array<{ deliveryStatus?: Record<string, DeliveryEntry> }> }>(
    accountId,
    'EmailSubmission/get',
    { ids: [submissionId], properties: ['id', 'deliveryStatus'] },
    opts,
  )
  return res.list?.[0]?.deliveryStatus ?? {}
}

export interface SendResult {
  submissionId: Id | null
  /** 被发送那封邮件的真实 id：新建草稿时它是从 `created` 里抠出来的，不是我们写的别名 */
  emailId: Id | null
  /** 草稿有没有被挪进已发送。发信成功但移动失败时调用点必须说实话，不能报「已发送」了事 */
  movedToSent: boolean
  /** 投递状态（按收件人键）。读不到就是空对象——什么都别说，别猜 */
  delivery: Record<string, DeliveryEntry>
  res: SetResponseLike
}

/**
 * 发送：同一批次里 Email/set 建 draft → EmailSubmission/set 用 creation-id（`#localId`）引用它，
 * 提交成功后**再单独**把草稿移动进已发送。
 *
 * 为什么移动要分两步：实测（正常模式 Stalwart 0.16.26）`EmailSubmission/set.create`
 * **不接受任何级联字段**——`onSuccessUpdateEmail` 无论键是真实邮件 id、`#` 创建别名、
 * 数组二元形式、只给 mailboxIds 还是只给 keywords，一律
 * `notCreated:{"sub":{"type":"invalidProperties","description":"Field could not be set.","properties":["onSuccessUpdateEmail"]}}`，
 * `onSuccessDestroyEmail` 同样被拒。带着它们发送就是每次都失败。
 * 而提交之后草稿也不会自己离开 Drafts（实测草稿仍是 `mailboxIds:{Drafts:true}`，
 * Sent 邮箱 totalEmails 仍是 0），所以只能客户端补一刀。
 * 第二步用真实 id 而不是 `#别名`：实测 `Email/set.update` 里用创建别名当键会被当
 * 不存在的对象（`notUpdated:{"#n1":{type:"notFound"}}`）。
 */
export async function sendFromDraft(
  accountId: Id,
  args: { draftEmailId: Id } | { createId: string; payload: DraftPayload },
  identityId: Id,
  sentMailboxId?: Id | null,
): Promise<SendResult> {
  const calls: CallSpec[] = []
  let draftRef: string
  if ('draftEmailId' in args) {
    draftRef = args.draftEmailId
  } else {
    calls.push({ callId: 'draft', method: 'Email/set', args: { accountId, create: { [args.createId]: buildDraftCreate(args.payload) } } })
    draftRef = creationRef(args.createId)
  }
  const subCreateId = 'submission'
  calls.push({
    callId: 'submit',
    method: 'EmailSubmission/set',
    args: {
      accountId,
      create: { [subCreateId]: { identityId, emailId: draftRef } },
    },
  })
  const res = await call(calls)
  const submit = res.byCallId.submit
  if (!submit?.ok) {
    const problem = submit?.problem ?? res.problems[0]
    throw new ApiError(problem?.status ?? 500, problem?.type ?? 'jmap/problem', problem?.status)
  }
  const data = (submit.data ?? {}) as SetResponseLike
  // 「已发送」不能只靠 await 没抛错：EmailSubmission/set 会把失败放进 notCreated
  // （identity 不对、正文超限、队列拒绝……），方法与 HTTP 层都是正常的。
  const okSubmit = createdIdOf(data, subCreateId)
  if (!okSubmit.ok) throw new ApiError(500, okSubmit.reason ?? 'jmap/set-failed', 500)

  // 提交成功后把草稿挪进已发送——这一步不能省，也不能塞进上面那一批（见函数头的实测）。
  // 键必须是**真实邮件 id**：同一批次里刚建的草稿，它的 id 只能从 Email/set 的 created 里拿。
  const draftData = res.byCallId.draft?.data as SetResponseLike | undefined
  const emailId = 'draftEmailId' in args
    ? args.draftEmailId
    : (draftData ? createdIdOf(draftData, args.createId).id ?? null : null)
  let movedToSent = false
  if (sentMailboxId && emailId) {
    // mailboxIds 是整体替换（实测），所以一次写入就同时做到「离开草稿箱」和「进已发送」。
    // 移动失败**不算发送失败**：信已经出去了，报成失败会让人重复发送。
    try {
      const move = await callOne<SetResponseLike>(accountId, 'Email/set', {
        update: { [emailId]: { mailboxIds: { [sentMailboxId]: true } } },
      })
      movedToSent = !setWriteFailed(move, emailId, 'update').failed
    } catch {
      movedToSent = false
    }
  }
  // 投递状态单独读一次：读不到不影响「信已交给服务器」这个事实，所以这里不抛错，
  // 拿不到就交回空对象，由调用点决定「什么都别说」。
  let delivery: Record<string, DeliveryEntry> = {}
  if (okSubmit.id) {
    try {
      delivery = await getSubmissionDelivery(accountId, okSubmit.id)
    } catch {
      delivery = {}
    }
  }
  return { submissionId: okSubmit.id ?? null, emailId, movedToSent, delivery, res: data }
}

/* ---------------------------------- Identity ---------------------------------- */

export async function getIdentities(accountId: Id, opts?: { signal?: AbortSignal }): Promise<Identity[]> {
  const res = await callOne<{ list: Identity[] }>(
    accountId,
    'Identity/get',
    // 实测属性名是 textSignature（不是 signature）；别名会各自成为一个 Identity，
    // 所以这里返回的不止一条，撰写框要用它做「以哪个地址发」。
    { properties: ['id', 'name', 'email', 'replyTo', 'textSignature', 'htmlSignature'] },
    opts,
  )
  return res.list ?? []
}

/* ---------------------------------- OOO ---------------------------------- */

export async function getVacationResponse(accountId: Id): Promise<VacationResponse | null> {
  const res = await callOne<{ list: VacationResponse[] }>(accountId, 'VacationResponse/get', {})
  return res.list?.[0] ?? null
}

export async function setVacationResponse(
  accountId: Id,
  value: Omit<VacationResponse, 'id'>,
  existingId: Id | null = null,
): Promise<VacationResponse | null> {
  // 固定单对象：服务端已给 id 就 update，没有就用创建 id 'vacation'
  const res = existingId
    ? await callOne<SetResponseLike>(accountId, 'VacationResponse/set', { update: { [existingId]: value } })
    : await callOne<SetResponseLike>(accountId, 'VacationResponse/set', { create: { vacation: value } })
  // 成功与否由 vacationSetOutcome 判：实测成功回 `updated:{singleton:null}`（值是 null），
  // 失败则方法照样 ok、原因在 notUpdated 里。真值判断会把成功读成失败，宽松判断会把失败读成成功。
  const outcome = vacationSetOutcome(res, existingId)
  return outcome.ok ? { id: outcome.id ?? existingId ?? 'singleton', ...value } : null
}

/* ---------------------------------- 轮询增量 ---------------------------------- */

export interface ChangesResult {
  /**
   * 键名是 `created`，不是 `new`。
   * 实测（Stalwart 0.16.26 + RFC 8620 §5.1）回的是 `created/updated/destroyed`；
   * 这里曾写成 `new`，于是 `e.new ?? []` 恒空——**新到的邮件永远触发不了刷新**，
   * 只有已读/删除这类 `updated` 才碰得到。mock 当时也返回 `created`，所以两边
   * 各自都"对"，拼起来才是哑的：这类错只有对着真上游才照得出来。
   */
  created: Id[]
  updated: Id[]
  destroyed: Id[]
  newState: string
  oldState?: string
  hasMoreChanges?: boolean
  /** needManageRollback 等扩展位，容忍存在 */
  [extra: string]: unknown
}

/**
 * `sinceState` 为 null 时必须**整个键不出现**，不能传 null（规则与取证见 ./changes.ts）。
 */
export async function emailChanges(accountId: Id, sinceState: string | null, opts?: { signal?: AbortSignal }): Promise<ChangesResult> {
  return callOne<ChangesResult>(accountId, 'Email/changes', changesArgs(sinceState), opts)
}

export async function mailboxChanges(accountId: Id, sinceState: string | null, opts?: { signal?: AbortSignal }): Promise<ChangesResult> {
  return callOne<ChangesResult>(accountId, 'Mailbox/changes', changesArgs(sinceState), opts)
}

/** 一期无推送：轮询周期。太小会放大 JMAP 请求数，太大未读延迟明显 */
export const POLL_INTERVAL_MS = 45_000
