import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Clock, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { EmptyState } from '@/framework/components/EmptyState'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { cancelScheduledSend, formatFullDate, listScheduledSends, type ScheduledSend } from './api'

export default function ScheduledDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const confirm = useConfirm()
  const [canceling, setCanceling] = useState<string | null>(null)
  const q = useQuery({
    queryKey: ['mail', 'scheduled'],
    queryFn: listScheduledSends,
    enabled: open,
    staleTime: 0,
    refetchOnMount: 'always',
  })

  const cancel = async (row: ScheduledSend) => {
    const ok = await confirm({
      title: t('mail.scheduledList.cancelConfirmTitle'),
      description: t('mail.scheduledList.cancelConfirmBody'),
      confirmText: t('mail.scheduledList.cancel'),
      destructive: true,
    })
    if (!ok) return
    setCanceling(row.id)
    try {
      await cancelScheduledSend(row.id)
      await qc.invalidateQueries({ queryKey: ['mail', 'scheduled'] })
      toast.success(t('mail.scheduledList.cancelled'))
    } catch {
      toast.error(t('mail.scheduledList.cancelFailed'))
    } finally {
      setCanceling(null)
    }
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={t('mail.scheduledList.title')} size="lg">
      {q.isLoading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('mail.scheduledList.loading')}
        </p>
      ) : q.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {t('mail.scheduledList.failed')}
        </p>
      ) : (q.data ?? []).length === 0 ? (
        <EmptyState icon={<Clock className="h-6 w-6" aria-hidden="true" />} title={t('mail.scheduledList.empty')} description={t('mail.scheduledList.emptyHint')} />
      ) : (
        <ul className="flex flex-col gap-2">
          {(q.data ?? []).map((row) => (
            <li key={row.id} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 md:flex-row md:items-center">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground">{row.subject || t('mail.list.noSubject')}</p>
                <p className="num mt-0.5 text-xs text-muted-foreground">
                  {formatFullDate(row.sendAt, i18n.language)} · {t(`mail.scheduledList.status.${row.status}`)}
                </p>
                {row.error ? <p className="mt-1 text-xs text-destructive">{t('mail.scheduledList.error', { reason: row.error })}</p> : null}
              </div>
              {row.status === 'pending' ? (
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 self-start md:h-9"
                  onClick={() => void cancel(row)}
                  disabled={canceling === row.id}
                >
                  <Trash2 className="me-1 h-4 w-4" aria-hidden="true" />
                  {t('mail.scheduledList.cancel')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </ResponsiveDialog>
  )
}
