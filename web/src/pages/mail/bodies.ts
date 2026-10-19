/**
 * 正文的取法（纯逻辑，不碰网络，所以能被 `node --test` 钉住）。
 *
 * 存在理由：实测正常模式的 Stalwart `Email/get.bodyValues` **永远是空 map**，正文只在
 * `textBody`/`htmlBody` 各部件的 `blobId` 里。原先 ReaderView 的 `pickBodyParts` 只认
 * `bodyValues[partId].value`，于是在任何一台健康的服务器上阅读区都是空白——
 * 这不是偶发 bug，是我们把规范里「可选」的那条当成了唯一通路。
 *
 * 这里的顺序是：**能不发网络就不发**（bodyValues 有值就用，兼容别的服务器与 mock），
 * 否则按部件 blobId 下载；两样都没有就是没有正文，绝不从 subject/收件人编内容。
 */
import type { Email, EmailBodyPart } from './api'

export interface BodyTexts {
  html: string
  text: string
}

/** 由调用点注入的「把这个部件取成文本」——bodies.ts 自己不发请求 */
export type PartFetcher = (part: EmailBodyPart) => Promise<string>

/** 该部件在 bodyValues 里的值（服务器没给值时是空串） */
function valueOf(email: Email, part: EmailBodyPart): string {
  const partId = typeof part.partId === 'string' ? part.partId : ''
  if (!partId) return ''
  const v = email.bodyValues?.[partId]?.value
  return typeof v === 'string' ? v : ''
}

/**
 * 按「值 → blob 下载」的顺序取一侧正文的全部部件文本，返回第一个非空白的结果。
 *
 * 多个部件是合法的（`multipart/alternative` 之外还有 `text/plain` 页脚之类），
 * 第一个恰好被 `maxBodyValueBytes` 截空时不能就此放弃；
 * 但**只返回一个**：把它们拼起来会造出一段真信里不存在的文字。
 *
 * `want` 是按 MIME 类型筛部件：实测只有一个 `text/html` 叶子部件的邮件，服务器会把它
 * **同时**放进 `textBody` 和 `htmlBody`（两边 partId 都是 "0"）。不筛类型的话，
 * 纯文本那一侧就会拿到整段 HTML，引用块里就是一屏标签。
 */
async function firstTextOf(
  email: Email,
  parts: EmailBodyPart[] | undefined,
  want: (type: string | null | undefined) => boolean,
  fetchPart: PartFetcher,
): Promise<string> {
  if (!Array.isArray(parts)) return ''
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (!want(part.type)) continue
    const inline = valueOf(email, part)
    if (inline.trim()) return inline
    if (part.blobId) {
      const got = await fetchPart(part)
      if (got.trim()) return got
    }
  }
  return ''
}

const isHtml = (type: string | null | undefined): boolean => /^text\/html/i.test(type ?? '')
/**
 * 没声明类型时**两路都放行**（只有 html 部件缺 type 时才会重复取一次，成本可接受）；
 * 但 `text/*` 里明确不是 html 的都算纯文本侧，`multipart` 之类的容器不当正文取。
 */
const isPlain = (type: string | null | undefined): boolean => {
  const t = (type ?? '').trim()
  if (!t) return true
  return /^text\//i.test(t) && !isHtml(t)
}

/**
 * 解析一封邮件的 HTML 与纯文本正文。
 *
 * `fetchPart` 失败（401、超限、mock 没有二进制）应返回空串而不是抛错：
 * 正文取不到时界面要能继续显示头部，报错由调用点自己决定怎么说。
 */
export async function resolveBodyTexts(
  email: Email | null | undefined,
  fetchPart: PartFetcher,
): Promise<BodyTexts> {
  if (!email) return { html: '', text: '' }
  const html = await firstTextOf(email, email.htmlBody, isHtml, fetchPart)
  const text = await firstTextOf(email, email.textBody, isPlain, fetchPart)
  return { html, text }
}
