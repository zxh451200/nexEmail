/**
 * 日历（三期）：只做**实测过**的那几件事——列日历、按时间窗查事件、建事件。
 *
 * 实测（Stalwart 0.16.26，2026-10-21，正常模式 + 普通账号）：
 * · 每个账号自带一个默认日历；`Calendar/get` 回 id/name/isDefault 等。
 * · `CalendarEvent/set.create` 用 `{"@type":"Event", calendarIds:{id:true}, title, start:"YYYY-MM-DDTHH:MM:SS", duration:"PT1H", timeZone}`
 *   能建，读回带 uid/updated。
 * · 重复规则字段名是 **`recurrenceRule`（单数对象）**；写 RFC 里的复数 `recurrenceRules` 会被 invalidProperties 拒。
 * · `CalendarEvent/query` 的 `after`/`before` 时间窗可用。
 * · `CalendarEvent/set.update`（改 title/start/duration）与 `destroy` 也已实测可用（2026-10-21）。
 * 没验过的（别在这版里假装支持）：参与人/提醒的写、提醒触发、复杂的重复规则编辑。
 */
import type { Id, MethodCall } from './api'
import { call } from './jmap'

export interface Calendar {
  id: Id
  name: string
  description?: string | null
  color?: string | null
  isDefault?: boolean
  isVisible?: boolean
  isSubscribed?: boolean
}

export interface CalendarParticipant {
  name?: string | null
  email?: string | null
  roles?: Record<string, boolean>
  participationStatus?: string
}

export interface CalendarEvent {
  id: Id
  uid?: string
  title?: string | null
  start: string
  duration: string
  timeZone?: string | null
  calendarIds: Record<Id, boolean>
  participants?: Record<string, CalendarParticipant>
  /** 实测字段名是**单数**；复数是 RFC 写法，这台服务器拒 */
  recurrenceRule?: Record<string, unknown> | null
  updated?: string
}

const EVENTS_PROPS = ['id', 'uid', 'title', 'start', 'duration', 'timeZone', 'calendarIds', 'participants', 'recurrenceRule', 'updated']

async function one<T>(accountId: Id, method: string, args: Record<string, unknown>): Promise<T> {
  // 日历方法不在 jmap-jam 的 Methods 联合里，用底层 tuple 形式；能力 URN 由 usingFor 按前缀映射
  const calls: MethodCall[] = [[method, { accountId, ...args }, 'c1']]
  const res = await call(calls)
  const r = res.byCallId.c1
  if (!r || !r.ok) throw new Error(r?.problem?.type ?? 'jmap/problem')
  return (r.data ?? {}) as T
}

export async function getCalendars(accountId: Id): Promise<Calendar[]> {
  const res = await one<{ list?: Calendar[] }>(accountId, 'Calendar/get', { ids: null, properties: ['id', 'name', 'description', 'color', 'isDefault', 'isVisible', 'isSubscribed'] })
  return res.list ?? []
}

/** 时间窗查询：只按 after/before（实测可用），不猜 inCalendar 的写法 */
export async function queryEvents(accountId: Id, after: string, before: string): Promise<Id[]> {
  const res = await one<{ ids?: Id[] }>(accountId, 'CalendarEvent/query', { filter: { after, before }, limit: 200 })
  return res.ids ?? []
}

export async function getEvents(accountId: Id, ids: Id[]): Promise<CalendarEvent[]> {
  if (ids.length === 0) return []
  const res = await one<{ list?: CalendarEvent[] }>(accountId, 'CalendarEvent/get', { ids, properties: EVENTS_PROPS })
  return res.list ?? []
}

export interface NewEvent {
  calendarId: Id
  title: string
  /** `YYYY-MM-DDTHH:MM:SS`（本地墙上时间，配 timeZone 一起发；实测服务器按字面收） */
  start: string
  /** ISO 8601 duration，如 `PT1H` */
  duration: string
  timeZone: string
}

export interface EventPatch {
  title?: string
  start?: string
  duration?: string
}

/**
 * 改事件：实测可用（`CalendarEvent/set.update` 改 title/start/duration 后读回即新值）。
 * 成功判据照项目统一口径：`updated` 里必须有这个 id（值 null 也算），见 keywords.ts。
 */
export async function updateEvent(accountId: Id, id: Id, patch: EventPatch): Promise<{ ok: boolean; reason?: string }> {
  const res = await one<{ updated?: Record<string, unknown> | null; notUpdated?: Record<string, { type?: string } | string> | null }>(
    accountId,
    'CalendarEvent/set',
    { update: { [id]: patch } },
  )
  const nu = res.notUpdated?.[id]
  if (nu) return { ok: false, reason: typeof nu === 'string' ? nu : (nu.type ?? 'notUpdated') }
  if (!res.updated || !Object.prototype.hasOwnProperty.call(res.updated, id)) {
    return { ok: false, reason: 'calendar/missing-updated-entry' }
  }
  return { ok: true }
}

/** 删事件：实测可用（`destroyed` 包含该 id）。 */
export async function destroyEvent(accountId: Id, id: Id): Promise<{ ok: boolean; reason?: string }> {
  const res = await one<{ destroyed?: Id[] | null; notDestroyed?: Record<string, { type?: string } | string> | null }>(
    accountId,
    'CalendarEvent/set',
    { destroy: [id] },
  )
  const nd = res.notDestroyed?.[id]
  if (nd) return { ok: false, reason: typeof nd === 'string' ? nd : (nd.type ?? 'notDestroyed') }
  if (!Array.isArray(res.destroyed) || !res.destroyed.includes(id)) {
    return { ok: false, reason: 'calendar/missing-destroyed-entry' }
  }
  return { ok: true }
}

export async function createEvent(accountId: Id, e: NewEvent): Promise<{ ok: boolean; id?: Id; reason?: string }> {
  const res = await one<{ created?: Record<string, { id?: Id } | null>; notCreated?: Record<string, { type?: string } | string> }>(
    accountId,
    'CalendarEvent/set',
    {
      create: {
        e1: {
          '@type': 'Event',
          calendarIds: { [e.calendarId]: true },
          title: e.title,
          start: e.start,
          duration: e.duration,
          timeZone: e.timeZone,
        },
      },
    },
  )
  const made = res.created?.e1
  if (made && typeof made === 'object' && made.id) return { ok: true, id: made.id }
  const why = res.notCreated?.e1
  const reason = typeof why === 'string' ? why : why?.type
  return { ok: false, reason: reason ?? 'calendar/created-missing' }
}
