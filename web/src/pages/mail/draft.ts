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

/** 这条关键字表是给「新建草稿」用的。 */
const DRAFT_CREATE_KEYWORDS: Record<string, boolean> = { '\\Seen': false }

/** 重建草稿时 create 用的固定别名（值本身不重要，重要的是别再和调用方的 createId 撞） */
export const REBUILD_ALIAS = 'rebuild'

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
 * 组装「把一份草稿改成现在这个样子」的 `Email/set` 载荷：**建一份新的、销毁旧的那份**。
 *
 * 为什么不能用 `update`：实测（正常模式 Stalwart 0.16.26）`Email/set.update` **只接受
 * `keywords` 与 `mailboxIds` 两个属性**，其余一律
 * `notUpdated:{id:{type:"invalidProperties",description:"Invalid property or value.",properties:["<属性名>"]}}`
 * ——`subject`、`sentAt`、`to/cc/bcc/from/replyTo`、`bodyStructure`、`bodyValues`、
 * `inReplyTo/references`、`messageId`、`headers` 全部被拒，而且**一个坏属性会让整条更新不落**
 * （发了 subject 那一次，`updated` 里根本没有这个 id）。
 * 也就是说「编辑草稿」在这条服务器上不存在，只能重建。
 * 一批里 `create` + `destroy` 实测同时记账成功（`created:[neu]` + `destroyed:[旧 id]`，
 * 旧的那封 `Email/get` 读不回来了）。
 *
 * keywords 走 create 的完整表（拿打开草稿时那份），所以旧草稿上用户在别处改的关键字
 * 有极小概率被带回旧值——这是重建的代价，比「内容根本存不下」小一个量级。
 */
export function draftRebuildSet(oldEmailId: string, p: DraftPayload): Record<string, unknown> {
  return {
    create: { [REBUILD_ALIAS]: buildDraftCreate(p) },
    destroy: [oldEmailId],
  }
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
