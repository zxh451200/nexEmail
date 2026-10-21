/**
 * 写信正文的纯文本 / 富文本互转。
 * HTML 输出一律转义，只把换行变成 <br>；不把用户输入的“类似 HTML”当标记解释。
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function textToHtml(text: string): string {
  if (!text) return ''
  return `<div>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</div>`
}

/**
 * 组装正文的两份表示。
 * 纯文本模式必须只用 text 生成 HTML——编辑器里可能还留着切换前的旧 HTML，
 * 直接复用它会把用户已经删掉的内容又发出去。
 */
export function bodySource(
  plain: boolean,
  html: string,
  text: string,
  htmlToText: (html: string) => string,
): { html: string; text: string } {
  if (plain) return { html: textToHtml(text), text }
  return { html, text: text || htmlToText(html) }
}
