/**
 * 草稿的 JMAP 载荷组装。
 *
 * 单独成文件（不留在 jmap.ts）只有一个理由：`jmap.ts` 带着 `@/framework/request/http` 的依赖链，
 * node 环境解析不了，于是「update 到底发没发 keywords」这种会**静默洗掉用户数据**的判定
 * 在 jmap.ts 里永远没有闸。放这里就能被 `node --test` 直接跑到。
 */
import type { EmailAddress, Id } from './api'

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

/** 这条关键字表是给「新建草稿」用的；更新时不能再发它（见 draftUpdatePatch）。 */
const DRAFT_CREATE_KEYWORDS: Record<string, boolean> = { '\\Seen': false }

/**
 * 组装 Email/set.**create** 的对象。
 * MIME 由服务端拼：这里只给 bodyStructure（multipart/alternative + 可选 mixed）与 bodyValues。
 */
export function buildDraftCreate(p: DraftPayload): Record<string, unknown> {
  return {
    mailboxIds: p.mailboxIds,
    keywords: p.keywords ?? { ...DRAFT_CREATE_KEYWORDS },
    subject: p.subject || '',
    from: p.from,
    to: p.to,
    ...(p.cc?.length ? { cc: p.cc } : {}),
    ...(p.bcc?.length ? { bcc: p.bcc } : {}),
    sentAt: new Date().toISOString(),
    bodyStructure: bodyStructureOf(p),
    bodyValues: p.bodyValues,
    ...(p.inReplyTo?.length ? { inReplyTo: p.inReplyTo } : {}),
    ...(p.references?.length ? { references: p.references } : {}),
  }
}

/**
 * 组装 Email/set.**update** 的对象：与 create 同形，但**一定不带 keywords**。
 *
 * 实测 Stalwart 对 `Email/set.update.keywords` 是整体替换。create 用的底表只有
 * `{'\Seen':false}`，如果 update 照抄它，那么每次自动保存都会把草稿上其它关键字抹掉：
 * 回复/转发草稿建时带的 `\Answered`（或 `\Forwarded`）在第一次自动保存后就没了，
 * 而且全程零报错——用户只知道"我回过的信怎么没标记了"。
 * JMAP 的 update 按属性生效，所以**省略这个属性**才等于「不动它的关键字」。
 */
export function draftUpdatePatch(p: DraftPayload): Record<string, unknown> {
  const patch = buildDraftCreate(p)
  delete patch.keywords
  return patch
}

function bodyStructureOf(p: DraftPayload): Record<string, unknown> {
  return {
    type: p.attachments?.length ? 'multipart/mixed' : 'multipart/alternative',
    parts: p.attachments?.length
      ? [
          { type: 'multipart/alternative', parts: partList(p) },
          ...p.attachments.map((a) => ({ type: a.type, blobId: a.blobId, size: a.size, name: a.name ?? null })),
        ]
      : partList(p),
  }
}

/**
 * 正文部件清单。
 *
 * 注意 `blobId: <partId>` 这一项**未经真机证实**：唯一可用的探针实例解析链是坏的
 * （任何 Email/get 都读回空正文，三种写法皆然），所以分不清这是 Stalwart 的毛病还是
 * 这个写法本身错。JMAP 规范里 blobId 指的是真 blob，不是 partId——正常服务器上
 * 第一件事就是验它（见 internal/mail/jmap/spike_test.go 的 A9）。改动前请先看那条的判定。
 */
function partList(p: DraftPayload): Array<Record<string, unknown>> {
  return [
    { partId: p.textBodyPartId, type: 'text/plain', blobId: p.textBodyPartId, size: byteLength(p.bodyValues[p.textBodyPartId]?.value ?? '') },
    { partId: p.htmlBodyPartId, type: 'text/html', blobId: p.htmlBodyPartId, size: byteLength(p.bodyValues[p.htmlBodyPartId]?.value ?? '') },
  ]
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length
}
