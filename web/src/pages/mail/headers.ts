/**
 * 完整信头的展示形状（纯函数）。
 * `Email/get` 的 `headers` 是 `Record<string, string[]>`；这里只做排序、空值剔除与拼接，
 * 不改写服务器给的内容——排障时看到原文比“整理过”的头更有用。
 */
import type { Email } from './api.ts'

export interface HeaderRow {
  name: string
  values: string[]
}

export function headerRows(headers: Email['headers'] | null | undefined): HeaderRow[] {
  if (!headers) return []
  return Object.entries(headers)
    .map(([name, values]) => ({
      name,
      values: (values ?? []).map((v) => String(v)).filter((v) => v.length > 0),
    }))
    .filter((row) => row.values.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function headerText(rows: HeaderRow[]): string {
  return rows.map((row) => row.values.map((v) => `${row.name}: ${v}`).join('\n')).join('\n')
}
