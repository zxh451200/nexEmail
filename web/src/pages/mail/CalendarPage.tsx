import { useMemo, useState } from 'react'
import { CalendarDays, Plus, Repeat } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { EmptyState } from '@/framework/components/EmptyState'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { cn } from '@/lib/utils'
import { accountIdFromSession, firstUsableAccount, sessionHasCapability, useJmapSession, useMailAccounts } from './api'
import { createEvent, getCalendars, getEvents, queryEvents } from './calendar'
import { CAP_CALENDARS } from './jmap'
import { calendarNameOf, eventEnd, groupEventsByDay, timeLabel, validateNewEvent } from './calendarView'

const HORIZON_DAYS = 30

function localDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`
}

/**
 * 日历（三期）：只做**实测过**的读与建。
 * 实测形状：CalendarEvent 的重复规则是 `recurrenceRule`（单数），`participants` 可读回；
 * 编辑/删除、提醒、参与人写回都没验过，所以界面上不提供（见 calendar.ts 顶部注释）。
 */
export default function CalendarPage() {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const accounts = useMailAccounts()
  const session = useJmapSession()
  const account = useMemo(() => firstUsableAccount(accounts.data), [accounts.data])
  const accountId = useMemo(() => accountIdFromSession(session.data, account?.stalwartAccountId), [session.data, account])

  const supported = useMemo(() => sessionHasCapability(session.data, CAP_CALENDARS), [session.data])
  const now = useMemo(() => new Date(), [])
  const from = useMemo(() => localDateTime(new Date(now.getFullYear(), now.getMonth(), now.getDate())), [now])
  const to = useMemo(() => localDateTime(new Date(now.getTime() + HORIZON_DAYS * 86400_000)), [now])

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
  const events = useMemo(() => eventsQ.data ?? [], [eventsQ.data])
  const groups = useMemo(() => groupEventsByDay(events), [events])

  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [date, setDate] = useState(() => {
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  })
  const [time, setTime] = useState('09:00')
  const [duration, setDuration] = useState('PT1H')
  const [saving, setSaving] = useState(false)

  const defaultCalendar = calendars.find((c) => c.isDefault) ?? calendars[0] ?? null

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
    if (!accountId || !defaultCalendar) {
      toast.error(t('mail.calendar.failed'))
      return
    }
    setSaving(true)
    try {
      const out = await createEvent(accountId, {
        calendarId: defaultCalendar.id,
        title: title.trim(),
        start: `${date}T${time}:00`,
        duration,
        // 发浏览器本地时区：start 是墙上时间，服务器按字面收（实测）
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      })
      if (!out.ok) {
        toast.error(t('mail.calendar.failedReason', { reason: out.reason ?? 'notCreated' }))
        return
      }
      setOpen(false)
      setTitle('')
      void qc.invalidateQueries({ queryKey: ['mail', 'calendar-events', accountId] })
      toast.success(t('mail.calendar.created'))
    } catch (e) {
      toast.error(t('mail.calendar.failedReason', { reason: e instanceof Error ? e.message : String(e) }))
    } finally {
      setSaving(false)
    }
  }

  const dateFmt = new Intl.DateTimeFormat(i18n.language, { month: 'long', day: 'numeric', weekday: 'short' })

  return (
    <PageContainer>
      <PageHeader
        title={t('mail.calendar.menu')}
        description={t('mail.calendar.description', { days: HORIZON_DAYS })}
        actions={
          supported ? (
            <Button type="button" onClick={() => setOpen(true)} disabled={!defaultCalendar}>
              <Plus className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.calendar.create')}
            </Button>
          ) : null
        }
      />

      {!supported ? (
        <EmptyState
          icon={<CalendarDays className="h-6 w-6" aria-hidden="true" />}
          title={t('mail.calendar.unsupported')}
          description={t('mail.calendar.unsupportedHint')}
        />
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
                    <span className="num w-14 shrink-0 text-sm font-medium text-foreground">{timeLabel(e.start)}</span>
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
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t('mail.calendar.scopeNote')}</p>

      <ResponsiveDialog open={open} onOpenChange={setOpen} title={t('mail.calendar.create')} size="md">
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
          <p className="text-xs text-muted-foreground">{t('mail.calendar.calendarNote', { name: defaultCalendar?.name ?? '—' })}</p>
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
