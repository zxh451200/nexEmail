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
import { createdIdOf, setBlobTemplates, setWriteFailed, vacationSetOutcome } from './api'
import type {
  CallResult,
  Email,
  EmailAddress,
  EmailFilter,
  Id,
  JmapRequest,
  JmapResponse,
  JmapSession,
  Mailbox,
  MethodCall,
  ProblemDetails,
  Thread,
  VacationResponse,
} from './api'

/* ------------------------------------------------------------------ */
/* capability 映射（与 jmap-jam 内置一致）                              */
/* ------------------------------------------------------------------ */

export const CAP_CORE = 'urn:ietf:params:jmap:core'
export const CAP_MAIL = 'urn:ietf:params:jmap:mail'
export const CAP_SUBMISSION = 'urn:ietf:params:jmap:submission'
export const CAP_VACATION = 'urn:ietf:params:jmap:vacationresponse'

const METHOD_CAP: Record<string, string> = {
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

/** 代理返回的 apiUrl 可能带 /api/v1 前缀，也可能已经带站点 origin；统一换算成 axios 可用的相对路径 */
export function toRequestPath(url: string | undefined, fallback: string): string {
  if (!url) return fallback
  try {
    const abs = new URL(url, window.location.origin)
    const path = abs.pathname + abs.search
    if (path.startsWith(API_BASE)) return path.slice(API_BASE.length) || '/'
    return path
  } catch {
    return url.startsWith(API_BASE) ? url.slice(API_BASE.length) || '/' : url
  }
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
 * 这里**带着正文三件套**（`textBody` / `htmlBody` / `bodyValues`），是有意付的代价：
 * 摘要只能由正文前缀算出来（keywords.ts 的 `snippetFrom`），而 `preview` 根本不是
 * JMAP 的 Email 属性——实测把它写进 properties 会被按规范静默忽略，响应里没有这个键，
 * 于是「摘要」列永远空白。除了请求正文，规范里没有第二条能拿到前缀的路。
 * 前缀的长度由 `LIST_SNIPPET_BODY_BYTES` 约束，不是把整封邮件拖进列表。
 */
const EMAIL_LIST_PROPS = [
  'id', 'threadId', 'subject', 'from', 'to', 'receivedAt', 'sentAt', 'size', 'keywords', 'mailboxIds',
  'textBody', 'htmlBody', 'bodyValues',
] as const
/**
 * 列表摘要要的正文前缀上限（**每封邮件、每个正文部件的字节数**，JMAP 的
 * `maxBodyValueBytes` 就是这个语义）。取 240 字节：中文约 80 字、英文约 240 字符，
 * 够填满一行摘要，又让一页 30 封最多带 7.2KB 正文回来。
 * 调用点必须显式传它——这个值一旦依赖默认值，就会退回「读者用的 2MB」那种把整封邮件
 * 塞进列表的写法（默认值见 getEmails）。
 */
export const LIST_SNIPPET_BODY_BYTES = 240
const EMAIL_READ_PROPS = [
  'id', 'threadId', 'mailboxIds', 'messageId', 'inReplyTo', 'references',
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
      // 一边把正文清空。读者走的就是这个默认值，所以在任何按规范实现的服务器上都是空白正文。
      // 上限取 2MB：比代理侧单个附件（25MB）小得多，够用又不会把整封大邮件一次性拖进内存。
      maxBodyValueBytes: opts?.maxBodyValueBytes ?? 2 << 20,
    },
    opts,
  )
  return res.list ?? []
}

export const EMAIL_LIST_PROPERTIES = EMAIL_LIST_PROPS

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

export async function destroyEmails(accountId: Id, ids: Id[]): Promise<SetResponseLike> {
  if (ids.length === 0) return {}
  return callOne<SetResponseLike>(accountId, 'Email/set', { destroy: ids })
}

/* ---------------------------------- 草稿 / 发送 ---------------------------------- */

export interface DraftPayload {
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  cc?: EmailAddress[]
  bcc?: EmailAddress[]
  /** partId → 正文；HTML 与纯文本各一个 partId */
  htmlBodyPartId: string
  textBodyPartId: string
  bodyValues: Record<string, { partId: string; value: string }>
  mailboxIds: Record<Id, boolean>
  keywords?: Record<string, boolean>
  /** 附件：bodyStructure 的 subParts + 已上传的 blobId */
  attachments?: Array<{ blobId: Id; size: number; type: string; name?: string | null }>
  inReplyTo?: string[]
  references?: string[]
  threadId?: Id | null
}

/**
 * 组装 Email/set.create 的对象。
 * MIME 由服务端拼：这里只给 bodyStructure（multipart/alternative + 可选 mixed）与 bodyValues。
 */
export function buildDraftCreate(p: DraftPayload): Record<string, unknown> {
  const bodyStructure: Record<string, unknown> = {
    type: p.attachments?.length ? 'multipart/mixed' : 'multipart/alternative',
    parts: p.attachments?.length
      ? [
          { type: 'multipart/alternative', parts: partList(p) },
          ...p.attachments.map((a) => ({ type: a.type, blobId: a.blobId, size: a.size, name: a.name ?? null })),
        ]
      : partList(p),
  }
  return {
    mailboxIds: p.mailboxIds,
    keywords: p.keywords ?? { '\\Seen': false },
    subject: p.subject || '',
    from: p.from,
    to: p.to,
    ...(p.cc?.length ? { cc: p.cc } : {}),
    ...(p.bcc?.length ? { bcc: p.bcc } : {}),
    sentAt: new Date().toISOString(),
    bodyStructure,
    bodyValues: p.bodyValues,
    ...(p.inReplyTo?.length ? { inReplyTo: p.inReplyTo } : {}),
    ...(p.references?.length ? { references: p.references } : {}),
  }
}

function partList(p: DraftPayload): Array<Record<string, unknown>> {
  return [
    { partId: p.textBodyPartId, type: 'text/plain', blobId: p.textBodyPartId, size: byteLength(p.bodyValues[p.textBodyPartId]?.value ?? '') },
    { partId: p.htmlBodyPartId, type: 'text/html', blobId: p.htmlBodyPartId, size: byteLength(p.bodyValues[p.htmlBodyPartId]?.value ?? '') },
  ]
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

/**
 * 保存草稿（create 或 update），返回创建 id → 真实 emailId 的映射。
 * 乐观并发：传 ifInState（上次 newState），冲突时代理/服务端返回 ifInStateMismatch。
 */
export async function saveDraft(
  accountId: Id,
  draft: { createId?: string; updateId?: string; payload: DraftPayload },
  ifInState?: string | null,
): Promise<{ res: SetResponseLike; emailId: Id | null }> {
  const body: Record<string, unknown> = {}
  if (draft.createId) body.create = { [draft.createId]: buildDraftCreate(draft.payload) }
  if (draft.updateId) {
    // 更新草稿时**不发 keywords**。实测 Stalwart 对 keywords 是整体替换，而 create 用的底表是
    // `{'\Seen':false}`：回复/转发草稿带着 `\Answered`（或 `\Forwarded`）建出来之后，
    // 第一次自动保存就会把它抹掉——用户以为「这封我回过了」的标记没了，而且没有任何报错。
    // （另外实测确认：把邮件放进 Drafts 邮箱**不会**让服务器自己加上 `$draft`，
    //  所以草稿归属只靠 mailboxIds，这里省略 keywords 不会动到它。）
    // JMAP 的 update 是**按属性**生效的，省略这个属性才等于「不动它的关键字」。
    const patch = buildDraftCreate(draft.payload)
    delete patch.keywords
    body.update = { [draft.updateId]: patch }
  }
  if (ifInState) body.ifInState = ifInState
  const res = await callOne<SetResponseLike>(accountId, 'Email/set', body)
  // 方法 ok 不代表草稿写进去了：失败在 notCreated/notUpdated 里。
  // 判不出来就返回成功，界面上会是「已保存」而草稿其实根本没落盘。
  // create 走 createdIdOf（既查 notCreated/缺键，也要求真能抠出 id）；
  // 「没抛错」不等于「写进去了」，判错一次就会在草稿箱里堆重复草稿。
  if (draft.createId) {
    const okCreate = createdIdOf(res, draft.createId)
    if (!okCreate.ok) throw new ApiError(500, okCreate.reason ?? 'jmap/set-failed', 500)
    return { res, emailId: okCreate.id ?? null }
  }
  const bad = setWriteFailed(res, draft.updateId ?? null, 'update')
  if (bad.failed) throw new ApiError(500, bad.reason ?? 'jmap/set-failed', 500)
  return { res, emailId: draft.updateId ?? null }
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
 * 发送：同一批次里 Email/set 建 draft → EmailSubmission/set 引用它的 id。
 * 引用用 JMAP 的 creation-id（`#localId`），不自己拼 multipart。
 */
export async function sendFromDraft(
  accountId: Id,
  args: { draftEmailId: Id } | { createId: string; payload: DraftPayload },
  identityId: Id,
  mailboxIdToRemoveDraft?: Id,
): Promise<{ submissionId: Id | null; res: SetResponseLike }> {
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
      ...(mailboxIdToRemoveDraft
        ? { onSuccessDestroyEmail: [creationRef(subCreateId)], onSuccessUpdateEmail: { [draftRef]: { keywords: { '\\Seen': true }, mailboxIds: { [mailboxIdToRemoveDraft]: true } } } }
        : {}),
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
  return { submissionId: okSubmit.id ?? null, res: data }
}

/* ---------------------------------- Identity ---------------------------------- */

export async function getIdentities(accountId: Id, opts?: { signal?: AbortSignal }): Promise<Array<{ id: Id; name: string; email: string }>> {
  const res = await callOne<{ list: Array<{ id: Id; name: string; email: string }> }>(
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
  new: Id[]
  updated: Id[]
  destroyed: Id[]
  newState: string
  /** needManageRollback 等扩展位，容忍存在 */
  [extra: string]: unknown
}

export async function emailChanges(accountId: Id, sinceState: string | null, opts?: { signal?: AbortSignal }): Promise<ChangesResult> {
  return callOne<ChangesResult>(accountId, 'Email/changes', { sinceState }, opts)
}

export async function mailboxChanges(accountId: Id, sinceState: string | null, opts?: { signal?: AbortSignal }): Promise<ChangesResult> {
  return callOne<ChangesResult>(accountId, 'Mailbox/changes', { sinceState }, opts)
}

/** 一期无推送：轮询周期。太小会放大 JMAP 请求数，太大未读延迟明显 */
export const POLL_INTERVAL_MS = 45_000
