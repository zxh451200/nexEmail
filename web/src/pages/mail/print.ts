/**
 * 打印页的头部 HTML（纯函数）。
 * 邮件正文由清洗管线处理；这里只拼我们自己生成的标题/收发件人/时间，
 * 所有值都转义，防止主题或显示名把打印窗口变成 HTML 注入点。
 */
export interface PrintHeaderMeta {
  subject: string
  from: string
  to: string
  date: string
  labels: { from: string; to: string; date: string }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function printHeaderHtml(meta: PrintHeaderMeta): string {
  const row = (label: string, value: string) =>
    value ? `<div style="margin:2px 0"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>` : ''
  return (
    '<header style="margin:0 0 16px;padding:0 0 12px;border-bottom:1px solid">' +
    `<h1 style="margin:0 0 8px;font-size:20px;line-height:1.3">${escapeHtml(meta.subject)}</h1>` +
    row(meta.labels.from, meta.from) +
    row(meta.labels.to, meta.to) +
    row(meta.labels.date, meta.date) +
    '</header>'
  )
}
