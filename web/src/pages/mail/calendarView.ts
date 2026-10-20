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

/** 事件结束时间（本地 Date）；start 解析不了返回 null */
export function eventEnd(e: Pick<CalendarEvent, 'start' | 'duration'>): Date | null {
  const t = Date.parse(e.start)
  if (Number.isNaN(t)) return null
  return new Date(t + durationMs(e.duration))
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
export function groupEventsByDay<E extends Pick<CalendarEvent, 'start'>>(events: E[]): DayGroup<E>[] {
  const byKey = new Map<string, { date: Date; events: E[] }>()
  for (const e of events) {
    const t = Date.parse(e.start)
    if (Number.isNaN(t)) continue
    const d = new Date(t)
    const key = dayKey(d)
    const cur = byKey.get(key)
    if (cur) cur.events.push(e)
    else byKey.set(key, { date: new Date(d.getFullYear(), d.getMonth(), d.getDate()), events: [e] })
  }
  return [...byKey.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => ({ key, date: v.date, events: v.events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start)) }))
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
