/**
 * 发件身份签名的组装（纯函数）。
 *
 * 实测身份里可取的是 `textSignature`；它可能带简单 HTML（mock 与真实身份都可能如此），
 * 但发送内容由我们拼装，所以这里统一转成**纯文本**再自己转义成 HTML——
 * 不把服务器里的签名原样塞进邮件正文，避免把一段未清洗的 HTML 带出去。
 */
export interface SignatureParts {
  text: string
  html: string
}

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
}

function decodeEntities(value: string): string {
  return value.replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (whole) => ENTITIES[whole] ?? whole)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function signatureParts(raw: string | null | undefined): SignatureParts | null {
  const source = (raw ?? '').trim()
  if (!source) return null
  const withBreaks = source
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, '\n')
  const text = decodeEntities(withBreaks.replace(/<[^>]*>/g, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!text) return null
  return { text, html: escapeHtml(text).replace(/\n/g, '<br>') }
}

/** 把签名拼到正文之后（引用仍由 Composer 在它之后追加） */
export function appendSignature(
  html: string,
  text: string,
  signature: SignatureParts | null,
  enabled: boolean,
): { html: string; text: string } {
  if (!enabled || !signature) return { html, text }
  const block = `<div class="mail-signature">${signature.html}</div>`
  return {
    html: html ? `${html}<br>${block}` : block,
    text: text ? `${text}\n\n-- \n${signature.text}` : `-- \n${signature.text}`,
  }
}

function normalized(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 草稿正文里已经有这段签名时，默认不再追加（否则每次续写都会多一截） */
export function bodyHasSignature(html: string, text: string, signature: SignatureParts | null): boolean {
  if (!signature) return false
  const needle = normalized(signature.text)
  if (!needle) return false
  return normalized(text).includes(needle) || normalized(html).includes(needle)
}
