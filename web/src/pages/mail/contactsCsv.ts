/**
 * 通讯录 CSV 导入/导出（纯函数）。
 * 只做数据形状转换；创建联系人仍走接口（服务端继续做长度/邮箱校验）。
 */
import type { MailContact, MailContactInput } from './api.ts'

type ContactTextField = 'name' | 'email' | 'phone' | 'company' | 'notes'

const HEADER_ALIASES: Record<string, ContactTextField> = {
  name: 'name',
  '姓名': 'name',
  email: 'email',
  '邮箱': 'email',
  '邮件': 'email',
  phone: 'phone',
  '电话': 'phone',
  '手机': 'phone',
  company: 'company',
  '公司': 'company',
  '单位': 'company',
  notes: 'notes',
  '备注': 'notes',
}

function escapeCell(value: string): string {
  const s = value ?? ''
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toContactsCsv(rows: MailContact[]): string {
  const header = ['name', 'email', 'phone', 'company', 'notes'].join(',')
  const body = rows.map((r) => [r.name, r.email, r.phone, r.company, r.notes].map(escapeCell).join(','))
  return '\uFEFF' + [header, ...body].join('\r\n') + '\r\n'
}

/** RFC 4180：双引号包裹、"" 转义、字段内可含逗号与换行 */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

export function parseContactsCsv(text: string): MailContactInput[] {
  const rows = parseCsv(text)
  if (rows.length === 0) return []
  const header = rows[0].map((h) => HEADER_ALIASES[h.trim().toLowerCase()] ?? null)
  const out: MailContactInput[] = []
  for (const row of rows.slice(1)) {
    const item: MailContactInput = { name: '', email: '', phone: '', company: '', notes: '', shared: false }
    header.forEach((key, i) => {
      if (key) item[key] = (row[i] ?? '').trim()
    })
    if (!item.name && !item.email) continue
    out.push(item)
  }
  return out
}
