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
  // 字段名是 subParts。写成 parts 的话服务器**照单收下但整段忽略**：
  // 邮件建得出来、size 也有值，导出的 MIME 却只有 boundary 行（正文全丢），
  // 全程零报错。实测见 internal/mail/jmap/spike_test.go 的 A9。
  return {
    type: p.attachments?.length ? 'multipart/mixed' : 'multipart/alternative',
    subParts: p.attachments?.length
      ? [
          { type: 'multipart/alternative', subParts: partList(p) },
          ...p.attachments.map((a) => ({
            type: a.type,
            blobId: a.blobId,
            size: a.size,
            name: a.name ?? null,
            // 不写这个就只有 `Content-Type: ...; name="x.pdf"`，没有 Content-Disposition，
            // 收件端的邮件客户端会把它当正文片段而不是附件（实测）。
            disposition: 'attachment',
          })),
        ]
      : partList(p),
  }
}

/**
 * 正文部件清单：`partId` + `type`，正文文本走同请求的 `bodyValues`。
 *
 * 实测（正常模式 Stalwart 0.16.26）这条路是通的：这样建的邮件，导出的 MIME 里
 * `text/plain` 与 `text/html` 两段都在，`Email/get` 也能按部件 blobId 取回文本。
 * 原先这里还写了一个 `blobId: <partId>`——那是把 partId 当 blob 引用，服务器会当成
 * 不存在的 blob 处理（引用不存在的 blobId 时 create 直接 `invalidProperties:
 * bodyStructure/blobId` 拒掉）。JMAP 的 blobId 指真 blob，部件文本不属于它，故删。
 */
function partList(p: DraftPayload): Array<Record<string, unknown>> {
  // 只给 partId + type。多给一个键都会让**整条 create 被拒**（实测）：
  // `blobId` 与 `partId` 同时出现 → `Cannot specify both "partId" and "blobId".`；
  // 带 `size` → `Cannot specify "size" when providing a "partId".`；带 `charset` 同样被拒。
  // size 由服务器按正文自己算，我们不该报。
  return [
    { partId: p.textBodyPartId, type: 'text/plain' },
    { partId: p.htmlBodyPartId, type: 'text/html' },
  ]
}
