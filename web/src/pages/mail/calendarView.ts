/**
 * 日历的纯展示逻辑（不 import 任何 I/O 模块，node --test 直接加载）。
 * JMAP 调用在 ./calendar.ts；这里只有类型引用（`import type` 在运行时会被抹掉）。
 */
import type { Calendar, CalendarEvent } from './calendar'

/* ------------------------------------------------------------------ */
/* 纯逻辑（node --test 直接测）                                          */
/* ------------------------------------------------------------------ */

/** `PT1H30M` → 毫秒；解析不了返回 0（宁可不显示结束时间，也不瞎猜） */
export function durationMs(duration: string | null | undefined): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(duration ?? '').trim())
  if (!m) return 0
  const [, d, h, min, s] = m
  return ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 * 60 + Number(min ?? 0) * 60 + Number(s ?? 0)) * 1000
}

/**
 * 某个 IANA 时区在给定 UTC 瞬间的偏移（毫秒，东正西负）。
 * 用 Intl 反解：把该瞬间按目标时区格式化，再把格式化结果当 UTC 读回来，两者之差就是偏移。
 * DST 切换的那一小时边界上可能差一小时——这是 Intl 反解法的固有近似，注释在此，别当精确解。
 */
function zoneOffsetMs(tz: string, utcMs: number): number | null {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    const parts: Record<string, string> = {}
    for (const p of fmt.formatToParts(new Date(utcMs))) parts[p.type] = p.value
    const asZone = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    )
    return asZone - utcMs
  } catch {
    return null
  }
}

/**
 * 事件的开始时刻（真正的 Date）。
 *
 * 实测形状：`start` 是**墙上时间**（`2026-11-01T10:00:00`），配一个 `timeZone`。
 * 以前直接 `Date.parse(start)` 会把它当浏览器本地时间——别的时区创建的事件会整体显示偏几个小时。
 * 有 timeZone 时先按该时区把墙上时间换成真实瞬间；没 timeZone 才退回本地解释。
 */
export function eventStart(e: Pick<CalendarEvent, 'start' | 'timeZone'>): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(e.start ?? '').trim())
  if (!m) return null
  const [, y, mo, d, h, mi, sec] = m
  const wallAsUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec ?? 0))
  const offset = e.timeZone ? zoneOffsetMs(e.timeZone, wallAsUtc) : null
  if (offset === null) {
    // 没有时区（或时区非法）：按 RFC 8984，墙上时间就是用户本地时间
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec ?? 0))
  }
  return new Date(wallAsUtc - offset)
}

/** 事件结束时间（真正的 Date）；start 解析不了返回 null */
export function eventEnd(e: Pick<CalendarEvent, 'start' | 'duration' | 'timeZone'>): Date | null {
  const t = eventStart(e)
  if (!t) return null
  return new Date(t.getTime() + durationMs(e.duration))
}

/** 事件开始时刻的本地 HH:MM；解析不了返回空串 */
export function eventTimeLabel(e: Pick<CalendarEvent, 'start' | 'timeZone'>): string {
  const t = eventStart(e)
  if (!t) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(t.getHours())}:${p(t.getMinutes())}`
}

/** 本地日期键 `YYYY-MM-DD`（按浏览器本地时区，不按 UTC——start 是墙上时间） */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export interface DayGroup<E> {
  key: string
  date: Date
  events: E[]
}

/** 按开始日期分组并按时间排序；start 解析不了的事件直接丢掉（不做一个"未知时间"的分组来吓人） */
export function groupEventsByDay<E extends Pick<CalendarEvent, 'start' | 'timeZone'>>(events: E[]): DayGroup<E>[] {
  const byKey = new Map<string, { date: Date; events: E[] }>()
  for (const e of events) {
    const start = eventStart(e)
    if (!start) continue
    const d = start
    const key = dayKey(d)
    const cur = byKey.get(key)
    if (cur) cur.events.push(e)
    else byKey.set(key, { date: new Date(d.getFullYear(), d.getMonth(), d.getDate()), events: [e] })
  }
  return [...byKey.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => ({
      key,
      date: v.date,
      events: v.events.sort((a, b) => (eventStart(a)?.getTime() ?? 0) - (eventStart(b)?.getTime() ?? 0)),
    }))
}

/** 事件的 HH:MM（本地墙上时间）；解析不了返回空串 */
export function timeLabel(start: string): string {
  const t = Date.parse(start)
  if (Number.isNaN(t)) return ''
  const d = new Date(t)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 表单校验：标题非空、日期与时间都有；返回 null 表示可以提交 */
export function validateNewEvent(form: { title: string; date: string; time: string }): 'title' | 'when' | null {
  if (!form.title.trim()) return 'title'
  if (!form.date || !form.time) return 'when'
  return null
}

/** 从事件里挑一个可展示的日历名（事件只存 id 集合） */
export function calendarNameOf(calendars: Pick<Calendar, 'id' | 'name'>[], e: Pick<CalendarEvent, 'calendarIds'>): string {
  const id = Object.keys(e.calendarIds ?? {}).find((k) => (e.calendarIds ?? {})[k] === true)
  if (!id) return ''
  return calendars.find((c) => c.id === id)?.name ?? ''
}

/**
 * 月历网格：给定年月（month 从 0 开始），返回 6×7=42 个格子（周日起始），
 * 格子可能落在上下月——调用方按 `getMonth()` 判断是否高亮本月。
 * 固定 6 行是为了让切换月份时高度不跳。
 */
export function monthMatrix(year: number, month: number): Date[][] {
  const first = new Date(year, month, 1)
  const start = new Date(year, month, 1 - first.getDay())
  const weeks: Date[][] = []
  for (let w = 0; w < 6; w += 1) {
    const row: Date[] = []
    for (let d = 0; d < 7; d += 1) {
      row.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + d))
    }
    weeks.push(row)
  }
  return weeks
}

/** 某个月的查询窗口：[本月 1 日 00:00, 下月 1 日 00:00) 的墙上时间串 */
export function monthRange(year: number, month: number): { from: string; to: string } {
  const p = (n: number) => String(n).padStart(2, '0')
  const from = `${year}-${p(month + 1)}-01T00:00:00`
  const next = new Date(year, month + 1, 1)
  const to = `${next.getFullYear()}-${p(next.getMonth() + 1)}-01T00:00:00`
  return { from, to }
}

/** 周视图：以周日为一周起点，返回给定日期所在周的 7 天 */
export function weekDays(date: Date): Date[] {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay())
  return Array.from({ length: 7 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))
}

/** 某周的查询窗口：[周日 00:00, 下周日 00:00) 的墙上时间串 */
export function weekRange(date: Date): { from: string; to: string } {
  const days = weekDays(date)
  const wall = (d: Date) => {
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T00:00:00`
  }
  const after = new Date(days[6].getFullYear(), days[6].getMonth(), days[6].getDate() + 1)
  return { from: wall(days[0]), to: wall(after) }
}
