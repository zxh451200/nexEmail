/**
 * 附件清单与预览判定（纯函数）。
 *
 * 旧逻辑把 `text/*` 一律过滤掉——真正的 txt/csv/log 附件因此从界面上消失；
 * 而正文叶子（text/plain、text/html）又没有名字，不能当成附件列出来。
 * 判据改成「有名字或有 attachment 处置」，正文叶子自然排除。
 */
import type { Email, EmailBodyPart } from './api.ts'

export type PreviewKind = 'image' | 'pdf' | 'text' | 'none'

/** 纯文本预览上限：再大就不往 DOM 里塞，直接让用户下载 */
export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024

/** 真正的附件：attachments 数组 + 嵌套部件里有名字/attachment 处置的叶子，按 blobId 去重 */
export function attachmentPartsOf(email: Email | null | undefined): EmailBodyPart[] {
  if (!email) return []
  const flat: EmailBodyPart[] = []
  const walk = (part: EmailBodyPart | null | undefined) => {
    if (!part) return
    flat.push(part)
    for (const child of part.subParts ?? []) walk(child)
  }
  for (const part of email.attachments ?? []) walk(part)
  for (const part of email.bodyStructure?.subParts ?? []) walk(part)

  const out: EmailBodyPart[] = []
  const seen = new Set<string>()
  for (const part of flat) {
    if (!part.blobId || part.cid) continue
    const named = !!part.name?.trim() || (part.disposition ?? '').toLowerCase() === 'attachment'
    if (!named) continue
    const key = String(part.blobId)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(part)
  }
  return out
}

export function previewKind(part: EmailBodyPart): PreviewKind {
  const type = (part.type ?? '').toLowerCase()
  const name = (part.name ?? '').toLowerCase()
  if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(name)) return 'image'
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf'
  if (type.startsWith('text/') || /^(application\/(json|xml|ld\+json)|text\/)/.test(type) || /\.(txt|csv|md|log|json|xml)$/.test(name)) {
    return 'text'
  }
  return 'none'
}

export function previewTextTooLarge(size: number | undefined, limit = TEXT_PREVIEW_MAX_BYTES): boolean {
  return typeof size === 'number' && size > limit
}

/** 原始邮件下载名：去掉路径分隔符与控制字符，空主题回落邮件 id */
export function emlFileName(subject: string | undefined, id: string): string {
  const base = (subject ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${base || id}.eml`
}
