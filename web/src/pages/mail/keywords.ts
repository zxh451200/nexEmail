/**
 * 邮箱页的纯函数（关键字标签、未读判定、挑账号、能力判定）。
 *
 * 单独成文件是为了能被 `node --test` 直接跑到：api.ts 里夹着 react-query 与 `@/framework` 的
 * 请求封装，node 环境解析不了那条依赖链，纯函数留在里面等于没有闸。
 * 运行：cd web && node --test src/pages/mail/
 */
import type { Email, JmapSession, Keywords, MailAccountItem } from './api.ts'

/** JMAP 的关键字键名带反斜杠（`\Seen`）。这里集中一处常量，避免各处手写转义各写各的。 */
export const KW_SEEN = '\\Seen'
export const KW_FLAGGED = '\\Flagged'
export const KW_ANSWERED = '\\Answered'
export const KW_FORWARDED = '\\Forwarded'
export const KW_JUNK = '$junk'

export function isUnread(email: Email | undefined): boolean {
  return !!email && email.keywords?.[KW_SEEN] !== true
}

export function isFlagged(email: Email | undefined): boolean {
  return !!email && email.keywords?.[KW_FLAGGED] === true
}

/** 邮件关键字标签：标星 / 已回复 / 已转发 / 垃圾 */
export function keywordsLabel(keywords: Keywords | undefined, t: (key: string) => string): string[] {
  const out: string[] = []
  if (!keywords) return out
  if (keywords[KW_FLAGGED]) out.push(t('mail.tag.flagged'))
  if (keywords[KW_ANSWERED]) out.push(t('mail.tag.answered'))
  if (keywords[KW_FORWARDED]) out.push(t('mail.tag.forwarded'))
  if (keywords[KW_JUNK]) out.push(t('mail.tag.junk'))
  return out
}

/**
 * 取第一个**能用**的邮箱账号：`provisioned` 为真（上游账号 id 与凭据都在台账里）。
 * 不能直接拿列表第一行 —— 没开通的行没有凭据，代理会 403，用户看到的是空白邮箱。
 */
export function firstUsableAccount(list: MailAccountItem[] | undefined): MailAccountItem | undefined {
  return list?.find((a) => a.provisioned && a.stalwartAccountId !== '')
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
 * 判定 VacationResponse/set 到底有没有写进去。
 *
 * 两条实测出来的形状，都得照办：
 *  1. 方法 ok **不等于**对象写成功：失败放在 `notUpdated`/`notCreated` 里，方法响应照样是 ok；
 *  2. 成功时 Stalwart 回的是 `updated:{singleton:null}`——值是 null，不是对象。
 *     所以判据必须是「键在不在」，写成 `if (res.updated?.[id])` 会把每一次成功都读成失败。
 */
export function vacationSetOutcome(res: SetLike, existingId?: string | null): { ok: boolean; id?: string } {
  if (existingId) {
    if (res.notUpdated && Object.keys(res.notUpdated).length > 0) return { ok: false }
    if (res.updated && Object.prototype.hasOwnProperty.call(res.updated, existingId)) return { ok: true, id: existingId }
    return { ok: false }
  }
  if (res.notCreated && Object.keys(res.notCreated).length > 0) return { ok: false }
  if (!res.created || !Object.prototype.hasOwnProperty.call(res.created, 'vacation')) return { ok: false }
  const v = res.created.vacation
  const id = typeof v === 'string' ? v : (v as { id?: string } | null | undefined)?.id
  return { ok: true, id: id ?? 'singleton' }
}
