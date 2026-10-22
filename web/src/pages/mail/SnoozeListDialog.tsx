import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlarmClock, BellOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { EmptyState } from '@/framework/components/EmptyState'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { cancelSnooze, formatFullDate, listSnoozes, type SnoozeTask } from './api'

export default function SnoozeListDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const confirm = useConfirm()
  const [canceling, setCanceling] = useState<string | null>(null)
  const q = useQuery({
    queryKey: ['mail', 'snooze'],
    queryFn: listSnoozes,
    enabled: open,
    staleTime: 0,
    refetchOnMount: 'always',
  })

  const cancel = async (row: SnoozeTask) => {
    const ok = await confirm({
      title: t('mail.snoozeList.cancelConfirmTitle'),
      description: t('mail.snoozeList.cancelConfirmBody'),
      confirmText: t('mail.snoozeList.cancel'),
    })
    if (!ok) return
    setCanceling(row.id)
    try {
      await cancelSnooze(row.id)
      await qc.invalidateQueries({ queryKey: ['mail', 'snooze'] })
      toast.success(t('mail.snoozeList.cancelled'))
    } catch {
      toast.error(t('mail.snoozeList.cancelFailed'))
    } finally {
      setCanceling(null)
    }
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={t('mail.snoozeList.title')} size="lg">
      {q.isLoading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('mail.snoozeList.loading')}
        </p>
      ) : q.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {t('mail.snoozeList.failed')}
        </p>
      ) : (q.data ?? []).length === 0 ? (
        <EmptyState icon={<BellOff className="h-6 w-6" aria-hidden="true" />} title={t('mail.snoozeList.empty')} description={t('mail.snoozeList.emptyHint')} />
      ) : (
        <ul className="flex flex-col gap-2">
          {(q.data ?? []).map((row) => (
            <li key={row.id} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 md:flex-row md:items-center">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">{row.subject || t('mail.list.noSubject')}</p>
                <p className="num mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                  <AlarmClock className="h-3.5 w-3.5" aria-hidden="true" />
                  {formatFullDate(row.wakeAt, i18n.language)} · {t(`mail.snoozeList.status.${row.status}`)}
                </p>
                {row.error ? <p className="mt-1 text-xs text-destructive">{t('mail.snoozeList.error', { reason: row.error })}</p> : null}
              </div>
              {row.status === 'pending' ? (
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 self-start md:h-9"
                  onClick={() => void cancel(row)}
                  disabled={canceling === row.id}
                >
                  {t('mail.snoozeList.cancel')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </ResponsiveDialog>
  )
}
