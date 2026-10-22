import { useMemo, useState } from 'react'
import { CalendarDays, Download, Pencil, Plus, Repeat, Trash2 } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { EmptyState } from '@/framework/components/EmptyState'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { cn } from '@/lib/utils'
import { accountIdFromSession, chooseMailAccount, sessionHasCapability, storedAccountId, useJmapSession, useMailAccounts } from './api'
import { createEvent, destroyEvent, getCalendars, getEvents, queryEvents, updateEvent, type CalendarEvent } from './calendar'
import { CAP_CALENDARS } from './jmap'
import { calendarNameOf, dayKey, eventEnd, eventStart, eventTimeLabel, groupEventsByDay, monthMatrix, monthRange, timeLabel, validateNewEvent, weekDays, weekRange } from './calendarView'
import { toIcs } from './calendarIcs'

const HORIZON_DAYS = 30

function localDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`
}

/** 事件 start → 表单的日期/时间（墙上时间按字面切，不做时区换算） */
function formOf(e: CalendarEvent): { date: string; time: string; duration: string } {
  const [date = '', rest = ''] = String(e.start ?? '').split('T')
  return { date, time: rest.slice(0, 5), duration: e.duration || 'PT1H' }
}

/**
 * 日历（三期）：查看 + 新建 + 编辑 + 删除——这四件事都在真机上验过形状
 * （`CalendarEvent/set` 的 create/update/destroy 均可用，2026-10-21）。
 * 不做：参与人/提醒的写、复杂重复规则编辑（未验）。
 */
export default function CalendarPage() {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const confirm = useConfirm()
  const accounts = useMailAccounts()
  const account = useMemo(() => chooseMailAccount(accounts.data, storedAccountId()), [accounts.data])
  const session = useJmapSession(account?.stalwartAccountId, !!account)
  const accountId = useMemo(() => accountIdFromSession(session.data, account?.stalwartAccountId), [session.data, account])

  const supported = useMemo(() => sessionHasCapability(session.data, CAP_CALENDARS), [session.data])
  const now = useMemo(() => new Date(), [])
  const [view, setView] = useState<'list' | 'month' | 'week'>('list')
  const [cursor, setCursor] = useState(() => new Date(now.getFullYear(), now.getMonth(), 1))
  // 查询窗口跟着视图走：列表看未来 30 天，月历看整月，周历看整周。
  const range = useMemo(() => {
    if (view === 'month') return monthRange(cursor.getFullYear(), cursor.getMonth())
    if (view === 'week') return weekRange(cursor)
    return {
      from: localDateTime(new Date(now.getFullYear(), now.getMonth(), now.getDate())),
      to: localDateTime(new Date(now.getTime() + HORIZON_DAYS * 86400_000)),
    }
  }, [view, cursor, now])
  const from = range.from
  const to = range.to

  const calendarsQ = useQuery({
    queryKey: ['mail', 'calendars', accountId],
    enabled: !!accountId && supported,
    queryFn: () => getCalendars(accountId!),
    staleTime: 5 * 60_000,
  })

  const eventsQ = useQuery({
    queryKey: ['mail', 'calendar-events', accountId, from, to],
    enabled: !!accountId && supported,
    queryFn: async () => {
      const ids = await queryEvents(accountId!, from, to)
      return getEvents(accountId!, ids)
    },
  })

  const calendars = calendarsQ.data ?? []
  const eventsByDay = useMemo(() => {
    const m = new Map<string, CalendarEvent[]>()
    for (const e of eventsQ.data ?? []) {
      const t = eventStart(e)
      if (!t) continue
      const k = dayKey(t)
      const cur = m.get(k)
      if (cur) cur.push(e)
      else m.set(k, [e])
    }
    return m
  }, [eventsQ.data])
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(i18n.language, { weekday: 'short' })
    // 2026-11-01 是周日：用它生成周日..周六的本地化标签
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2026, 10, 1 + i)))
  }, [i18n.language])
  const events = useMemo(() => eventsQ.data ?? [], [eventsQ.data])
  const groups = useMemo(() => groupEventsByDay(events), [events])
  const week = useMemo(() => weekDays(cursor), [cursor])
  const weekLabel = useMemo(() => {
    const head = new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'short', day: 'numeric' }).format(week[0])
    const tail = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric' }).format(week[6])
    return `${head} – ${tail}`
  }, [week, i18n.language])

  const switchView = (next: 'list' | 'month' | 'week') => {
    if (next === view) return
    if (next === 'week') setCursor(new Date(now.getFullYear(), now.getMonth(), now.getDate()))
    else if (next === 'month') setCursor(new Date(cursor.getFullYear(), cursor.getMonth(), 1))
    setView(next)
  }

  const exportIcs = () => {
    const ics = toIcs(events, { calendarName: t('mail.calendar.menu') })
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `calendar-${dayKey(new Date())}.ics`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [date, setDate] = useState(() => {
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  })
  const [time, setTime] = useState('09:00')
  const [duration, setDuration] = useState('PT1H')
  // 目标日历：默认日历；多日历时可改（实测 Calendar/set.create 可建多个、Calendar/get 会列出全部）
  const [calendarId, setCalendarId] = useState<string>('')
  const [saving, setSaving] = useState(false)

  const defaultCalendar = calendars.find((c) => c.isDefault) ?? calendars[0] ?? null

  const openCreate = () => {
    setEditingId(null)
    setTitle('')
    setDuration('PT1H')
    setCalendarId(defaultCalendar?.id ?? '')
    setOpen(true)
  }

  const openEdit = (e: CalendarEvent) => {
    const f = formOf(e)
    setEditingId(e.id)
    setTitle(e.title ?? '')
    setDate(f.date)
    setTime(f.time)
    setDuration(f.duration)
    setOpen(true)
  }

  const submit = async () => {
    const bad = validateNewEvent({ title, date, time })
    if (bad === 'title') {
      toast.error(t('mail.calendar.needTitle'))
      return
    }
    if (bad === 'when') {
      toast.error(t('mail.calendar.needWhen'))
      return
    }
    if (!accountId || (!editingId && !defaultCalendar)) {
      toast.error(t('mail.calendar.failed'))
      return
    }
    const start = `${date}T${time}:00`
    setSaving(true)
    try {
      const out = editingId
        ? await updateEvent(accountId, editingId, { title: title.trim(), start, duration })
        : await createEvent(accountId, {
            calendarId: calendarId || defaultCalendar!.id,
            title: title.trim(),
            start,
            duration,
            // 发浏览器本地时区：start 是墙上时间，服务器按字面收（实测）
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          })
      if (!out.ok) {
        toast.error(t('mail.calendar.failedReason', { reason: out.reason ?? 'notCreated' }))
        return
      }
      setOpen(false)
      void qc.invalidateQueries({ queryKey: ['mail', 'calendar-events', accountId] })
      toast.success(editingId ? t('mail.calendar.updated') : t('mail.calendar.created'))
    } catch (e) {
      toast.error(t('mail.calendar.failedReason', { reason: e instanceof Error ? e.message : String(e) }))
    } finally {
      setSaving(false)
    }
  }

  const remove = (e: CalendarEvent) =>
    void (async () => {
      if (!accountId) return
      const ok = await confirm({
        title: t('mail.calendar.deleteTitle'),
        description: t('mail.calendar.deleteBody', { title: e.title || t('mail.calendar.untitled') }),
        confirmText: t('mail.calendar.deleteConfirm'),
        destructive: true,
      })
      if (!ok) return
      try {
        const out = await destroyEvent(accountId, e.id)
        if (!out.ok) {
          toast.error(t('mail.calendar.failedReason', { reason: out.reason ?? 'notDestroyed' }))
          return
        }
        void qc.invalidateQueries({ queryKey: ['mail', 'calendar-events', accountId] })
        toast.success(t('mail.calendar.deleted'))
      } catch (err) {
        toast.error(t('mail.calendar.failedReason', { reason: err instanceof Error ? err.message : String(err) }))
      }
    })()

  const dateFmt = new Intl.DateTimeFormat(i18n.language, { month: 'long', day: 'numeric', weekday: 'short' })

  return (
    <PageContainer>
      <PageHeader
        title={t('mail.calendar.menu')}
        description={t('mail.calendar.description', { days: HORIZON_DAYS })}
        actions={
          supported ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant={view === 'list' ? 'default' : 'outline'} onClick={() => switchView('list')}>
                {t('mail.calendar.viewList')}
              </Button>
              <Button type="button" variant={view === 'month' ? 'default' : 'outline'} onClick={() => switchView('month')}>
                {t('mail.calendar.viewMonth')}
              </Button>
              <Button type="button" variant={view === 'week' ? 'default' : 'outline'} onClick={() => switchView('week')}>
                {t('mail.calendar.viewWeek')}
              </Button>
              <Button type="button" variant="outline" onClick={exportIcs} disabled={events.length === 0}>
                <Download className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.calendar.exportIcs')}
              </Button>
              <Button type="button" onClick={openCreate} disabled={!defaultCalendar}>
                <Plus className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.calendar.create')}
              </Button>
            </div>
          ) : null
        }
      />

      {!supported ? (
        <EmptyState
          icon={<CalendarDays className="h-6 w-6" aria-hidden="true" />}
          title={t('mail.calendar.unsupported')}
          description={t('mail.calendar.unsupportedHint')}
        />
      ) : view === 'month' ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}>
              {t('mail.calendar.prevMonth')}
            </Button>
            <h2 className="text-sm font-medium text-foreground">
              {new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'long' }).format(cursor)}
            </h2>
            <Button type="button" variant="outline" size="sm" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}>
              {t('mail.calendar.nextMonth')}
            </Button>
          </div>
          {eventsQ.isError ? (
            <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              {t('mail.calendar.failed')}
            </p>
          ) : (
            <div className="grid grid-cols-7 gap-1">
              {weekdays.map((w) => (
                <div key={w} className="px-1 pb-1 text-center text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {w}
                </div>
              ))}
              {monthMatrix(cursor.getFullYear(), cursor.getMonth()).flat().map((d) => {
                const key = dayKey(d)
                const inMonth = d.getMonth() === cursor.getMonth()
                const list = eventsByDay.get(key) ?? []
                return (
                  <div
                    key={key}
                    className={cn(
                      'min-h-20 rounded-lg border p-1.5 text-start',
                      inMonth ? 'border-border bg-card' : 'border-transparent bg-muted/30 text-muted-foreground',
                    )}
                  >
                    <div className={cn('num text-xs', inMonth ? 'text-foreground' : 'text-muted-foreground')}>{d.getDate()}</div>
                    <div className="mt-1 flex flex-col gap-0.5">
                      {list.slice(0, 2).map((e) => (
                        <span key={e.id} className="truncate rounded bg-primary/10 px-1 text-[11px] text-foreground">
                          {eventTimeLabel(e)} {e.title || t('mail.calendar.untitled')}
                        </span>
                      ))}
                      {list.length > 2 ? <span className="text-[11px] text-muted-foreground">{t('mail.calendar.moreEvents', { n: list.length - 2 })}</span> : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      ) : view === 'week' ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setCursor(new Date(week[0].getFullYear(), week[0].getMonth(), week[0].getDate() - 7))}>
              {t('mail.calendar.prevWeek')}
            </Button>
            <h2 className="text-sm font-medium text-foreground">{weekLabel}</h2>
            <Button type="button" variant="outline" size="sm" onClick={() => setCursor(new Date(week[6].getFullYear(), week[6].getMonth(), week[6].getDate() + 1))}>
              {t('mail.calendar.nextWeek')}
            </Button>
          </div>
          {eventsQ.isError ? (
            <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
              {t('mail.calendar.failed')}
            </p>
          ) : eventsQ.isLoading ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t('mail.calendar.loading')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-7">
              {week.map((d, i) => {
                const key = dayKey(d)
                const list = eventsByDay.get(key) ?? []
                const today = key === dayKey(now)
                return (
                  <section
                    key={key}
                    className={cn(
                      'flex min-h-32 flex-col gap-1 rounded-lg border p-1.5',
                      today ? 'border-primary/60 bg-primary/5' : 'border-border bg-card',
                    )}
                  >
                    <h3 className={cn('text-xs font-medium', today ? 'text-primary' : 'text-muted-foreground')}>
                      {weekdays[i]} <span className="num">{d.getDate()}</span>
                    </h3>
                    <ul className="flex flex-col gap-0.5">
                      {list.slice(0, 5).map((e) => (
                        <li key={e.id} className="truncate rounded bg-primary/10 px-1 text-[11px] text-foreground">
                          <span className="num me-1 text-muted-foreground">{eventTimeLabel(e)}</span>
                          {e.title || t('mail.calendar.untitled')}
                        </li>
                      ))}
                      {list.length > 5 ? <li className="text-[11px] text-muted-foreground">{t('mail.calendar.moreEvents', { n: list.length - 5 })}</li> : null}
                    </ul>
                  </section>
                )
              })}
            </div>
          )}
        </div>
      ) : eventsQ.isLoading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('mail.calendar.loading')}
        </p>
      ) : eventsQ.isError ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {t('mail.calendar.failed')}
        </p>
      ) : groups.length === 0 ? (
        <EmptyState icon={<CalendarDays className="h-6 w-6" aria-hidden="true" />} title={t('mail.calendar.empty')} description={t('mail.calendar.emptyHint')} />
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map((g) => (
            <section key={g.key} className="flex flex-col gap-2">
              <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{dateFmt.format(g.date)}</h2>
              <ul className="flex flex-col gap-2">
                {g.events.map((e) => (
                  <li key={e.id} className="card-edge flex min-h-11 items-start gap-3 rounded-xl border border-border bg-card p-3">
                    <span className="num w-14 shrink-0 text-sm font-medium text-foreground">{eventTimeLabel(e)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">{e.title || t('mail.calendar.untitled')}</span>
                        {e.recurrenceRule ? <Repeat className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
                      </span>
                      <span className={cn('block truncate text-xs text-muted-foreground')}>
                        {[calendarNameOf(calendars, e), e.timeZone].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className="num shrink-0 text-xs text-muted-foreground">
                      {(() => {
                        const end = eventEnd(e)
                        return end ? timeLabel(localDateTime(end)) : ''
                      })()}
                    </span>
                    <Button type="button" size="sm" variant="ghost" aria-label={t('mail.calendar.edit')} onClick={() => openEdit(e)}>
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button type="button" size="sm" variant="ghost" aria-label={t('mail.calendar.deleteTitle')} onClick={() => remove(e)}>
                      <Trash2 className="h-4 w-4 text-destructive" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t('mail.calendar.scopeNote')}</p>

      <ResponsiveDialog open={open} onOpenChange={setOpen} title={editingId ? t('mail.calendar.edit') : t('mail.calendar.create')} size="md">
        <div className="flex flex-col gap-3 p-1">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('mail.calendar.fieldTitle')}</span>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} aria-label={t('mail.calendar.fieldTitle')} />
          </label>
          <div className="flex flex-wrap gap-3">
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-sm">
              <span className="text-muted-foreground">{t('mail.calendar.fieldDate')}</span>
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label={t('mail.calendar.fieldDate')} />
            </label>
            <label className="flex min-w-28 flex-1 flex-col gap-1 text-sm">
              <span className="text-muted-foreground">{t('mail.calendar.fieldTime')}</span>
              <Input type="time" value={time} onChange={(e) => setTime(e.target.value)} aria-label={t('mail.calendar.fieldTime')} />
            </label>
            <label className="flex min-w-32 flex-1 flex-col gap-1 text-sm">
              <span className="text-muted-foreground">{t('mail.calendar.fieldDuration')}</span>
              <select
                value={duration}
                onChange={(e) => setDuration(e.target.value)}
                aria-label={t('mail.calendar.fieldDuration')}
                className="h-11 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                <option value="PT30M">{t('mail.calendar.minutes', { n: 30 })}</option>
                <option value="PT1H">{t('mail.calendar.hours', { n: 1 })}</option>
                <option value="PT2H">{t('mail.calendar.hours', { n: 2 })}</option>
                <option value="P1D">{t('mail.calendar.oneDay')}</option>
              </select>
            </label>
          </div>
          {!editingId && calendars.length > 1 ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted-foreground">{t('mail.calendar.fieldCalendar')}</span>
              <select
                value={calendarId || defaultCalendar?.id || ''}
                onChange={(e) => setCalendarId(e.target.value)}
                aria-label={t('mail.calendar.fieldCalendar')}
                className="h-11 rounded-md border bg-background px-2 text-sm text-foreground"
              >
                {calendars.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {!editingId && calendars.length <= 1 ? (
            <p className="text-xs text-muted-foreground">{t('mail.calendar.calendarNote', { name: defaultCalendar?.name ?? '—' })}</p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              {t('mail.calendar.cancel')}
            </Button>
            <Button type="button" onClick={() => void submit()} disabled={saving}>
              {t('mail.calendar.save')}
            </Button>
          </div>
        </div>
      </ResponsiveDialog>
    </PageContainer>
  )
}
