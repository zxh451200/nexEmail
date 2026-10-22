/**
 * 日历导出为 iCalendar（纯函数）。
 * 事件本身是墙上时间 + 时区；导出时统一换成 UTC（DTSTART/DTEND…Z），避免客户端把墙上时间当本地时间。
 * 重复规则暂不展开/编码：本文件只导出当前查询到的实例，避免导出一个客户端解不了的 RRULE。
 */
import type { CalendarEvent } from './calendar'
import { eventEnd, eventStart } from './calendarView.ts'

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function icsUtc(d: Date): string {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

export function icsEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
}

/** RFC 5545 每行 75 octet 折行；续行以一个空格开头 */
export function foldIcsLine(line: string): string {
  const encoder = new TextEncoder()
  let out = ''
  let bytes = 0
  for (const ch of line) {
    const n = encoder.encode(ch).length
    if (bytes + n > 75) {
      out += '\r\n '
      bytes = 1
    }
    out += ch
    bytes += n
  }
  return out
}

export interface IcsOptions {
  calendarName?: string
  /** 测试固定 DTSTAMP；生产默认当前时间 */
  now?: Date
}

export function toIcs(events: CalendarEvent[], opts: IcsOptions = {}): string {
  const now = opts.now ?? new Date()
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//NexAdmin//NexMail Calendar//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${icsEscape(opts.calendarName || 'NexMail')}`,
  ]
  for (const e of events) {
    const start = eventStart(e)
    const end = eventEnd(e)
    if (!start || !end) continue
    lines.push(
      'BEGIN:VEVENT',
      `UID:${icsEscape(e.uid || e.id)}@nexemail`,
      `DTSTAMP:${icsUtc(now)}`,
      `DTSTART:${icsUtc(start)}`,
      `DTEND:${icsUtc(end)}`,
      `SUMMARY:${icsEscape(e.title || '')}`,
      'END:VEVENT',
    )
  }
  lines.push('END:VCALENDAR')
  return lines.map(foldIcsLine).join('\r\n') + '\r\n'
}
