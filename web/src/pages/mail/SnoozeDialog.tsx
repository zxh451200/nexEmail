import { useState } from 'react'
import { AlarmClock } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { createSnooze, type Id, type SnoozeItem } from './api'

function localDateTimeInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function SnoozeDialog({
  open,
  onOpenChange,
  accountId,
  items,
  onDone,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  accountId: Id | null
  items: SnoozeItem[]
  onDone?: () => void
}) {
  const { t, i18n } = useTranslation()
  const [wakeAt, setWakeAt] = useState(() => localDateTimeInput(new Date(Date.now() + 3600_000)))
  const [saving, setSaving] = useState(false)

  const submit = async () => {
    if (!accountId || items.length === 0) return
    const at = new Date(wakeAt)
    if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 60_000) {
      toast.error(t('mail.snooze.invalid'))
      return
    }
    setSaving(true)
    try {
      await createSnooze(accountId, items, at.toISOString())
      toast.success(
        t('mail.snooze.created', {
          at: new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(at),
        }),
      )
      onDone?.()
      onOpenChange(false)
    } catch {
      toast.error(t('mail.snooze.failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={t('mail.snooze.title')} size="md">
      <div className="flex flex-col gap-3 p-1">
        <p className="text-sm text-muted-foreground">{t('mail.snooze.description', { n: items.length })}</p>
        <ul className="max-h-40 overflow-y-auto rounded-lg border border-border bg-muted/20 p-2 text-sm">
          {items.map((item) => (
            <li key={item.emailId} className="truncate py-0.5 text-foreground">
              {item.subject || t('mail.list.noSubject')}
            </li>
          ))}
        </ul>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted-foreground">{t('mail.snooze.wakeAt')}</span>
          <Input
            type="datetime-local"
            value={wakeAt}
            min={localDateTimeInput(new Date(Date.now() + 60_000))}
            onChange={(e) => setWakeAt(e.target.value)}
            disabled={saving}
            aria-label={t('mail.snooze.wakeAt')}
          />
        </label>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" className="h-11 md:h-9" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button type="button" className="h-11 md:h-9" onClick={() => void submit()} disabled={saving || items.length === 0}>
            <AlarmClock className="me-1 h-4 w-4" aria-hidden="true" />
            {t('mail.snooze.confirm')}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
  )
}
