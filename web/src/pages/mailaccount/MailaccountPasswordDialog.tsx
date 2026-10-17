import { useEffect, useState, type FormEvent } from 'react'
import { AlertTriangle, Check, Copy, Download, KeyRound, RefreshCw, Trash2, Zap } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { EmptyState } from '@/framework/components/EmptyState'
import { FormGrid, FormLayout } from '@/framework/components/FormLayout'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Badge } from '@/framework/ui/badge'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Skeleton } from '@/framework/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  errorText,
  isServiceUnavailable,
  useIssueMailaccountPassword,
  useMailaccountPasswords,
  useRevokeMailaccountPassword,
  type IssuedPassword,
  type Mailaccount,
  type MailaccountPassword,
} from './api'

/** 手机上的行内操作至少 44px；桌面恢复框架默认尺寸。 */
const TOUCH = 'min-h-11 min-w-11 md:min-h-0 md:min-w-0'

function fmt(v: string | null, lang: string): string {
  if (!v) return ''
  const d = new Date(v.length === 10 ? v + 'T00:00:00' : v.replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return v
  return new Intl.DateTimeFormat(lang, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d)
}

/** 下载文件名用得到：标签里的字符不可信，只留安全字符。 */
function fileStem(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)
}

export interface MailaccountPasswordDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 当前行；null 时不渲染 */
  account: Mailaccount | null
  /** 抽屉里也能直接发起开通（复用页面的确认 + 提示逻辑） */
  onProvision: (account: Mailaccount) => void
  provisioning?: boolean
}

export function MailaccountPasswordDialog({
  open,
  onOpenChange,
  account,
  onProvision,
  provisioning,
}: MailaccountPasswordDialogProps) {
  const { t, i18n } = useTranslation()
  const confirm = useConfirm()
  const accountId = open ? account?.id : undefined
  const list = useMailaccountPasswords(accountId)
  const issue = useIssueMailaccountPassword()
  const revokeMut = useRevokeMailaccountPassword()

  const [label, setLabel] = useState('')
  const [expireDays, setExpireDays] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  /** 一次性明文只活在这里：关窗 / 换行即清空，不落 storage、不进 URL、不进日志。 */
  const [issued, setIssued] = useState<IssuedPassword | null>(null)
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')

  useEffect(() => {
    setLabel('')
    setExpireDays('')
    setFormError(null)
    setIssued(null)
    setCopied('idle')
  }, [open, accountId])

  if (!account) return null

  const submitIssue = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!account) return
    const name = label.trim()
    if (!name) {
      setFormError(t('mailaccount.password.labelRequired'))
      return
    }
    const raw = expireDays.trim()
    const days = raw === '' ? 0 : Math.trunc(Number(raw))
    if (!Number.isFinite(days) || days < 0 || days > 3650) {
      setFormError(t('mailaccount.password.expireDaysRange'))
      return
    }
    setFormError(null)
    try {
      const res = await issue.mutateAsync({ accountId: account.id, data: { label: name, expireDays: days } })
      setIssued(res)
      setCopied('idle')
      setLabel('')
      setExpireDays('')
    } catch (err) {
      setFormError(errorText(err, t('mailaccount.password.issueFailed')))
    }
  }

  const copy = async () => {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.password)
      setCopied('ok')
    } catch {
      setCopied('failed')
    }
  }

  const download = () => {
    if (!issued) return
    const body = [
      `${t('mailaccount.field.email')}: ${account.email}`,
      `${t('mailaccount.password.field.label')}: ${issued.label}`,
      `${t('mailaccount.password.field.password')}: ${issued.password}`,
    ].join('\n')
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `app-password-${fileStem(issued.label) || issued.id}.txt`
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const revoke = async (row: MailaccountPassword) => {
    const ok = await confirm({
      destructive: true,
      title: t('mailaccount.password.action.revoke'),
      description: t('mailaccount.password.revokeConfirm', { label: row.label || row.id }),
    })
    if (!ok) return
    try {
      await revokeMut.mutateAsync({ accountId: account.id, passwordId: row.id })
      toast.success(t('mailaccount.password.revokeSuccess'))
    } catch (err) {
      toast.error(errorText(err, t('mailaccount.password.revokeFailed')))
    }
  }

  const rows = list.data ?? []
  const unavailable = list.isError && isServiceUnavailable(list.error)

  const body = (
    <div className="flex flex-col gap-4">
      {!account.provisioned ? (
        <div className="rounded-lg border border-border bg-muted p-3">
          <p className="flex items-start gap-2 text-sm text-foreground">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t('mailaccount.password.notProvisioned')}</span>
          </p>
          <Can perm="mailaccount:edit">
            <Button
              variant="outline"
              size="sm"
              className={cn('mt-2', TOUCH)}
              disabled={provisioning}
              onClick={() => onProvision(account)}
            >
              <Zap aria-hidden="true" />
              {t('mailaccount.action.provision')}
            </Button>
          </Can>
        </div>
      ) : null}

      {issued ? (
        <section className="rounded-lg border border-primary/50 bg-muted p-3">
          <p className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <KeyRound className="size-4 shrink-0" aria-hidden="true" />
            {t('mailaccount.password.once.title')}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{t('mailaccount.password.once.warning')}</p>
          <p className="mt-2 break-words text-xs text-foreground">{issued.label}</p>
          <div className="mt-1 rounded-md border border-border bg-background p-3">
            <code className="num block break-all select-all text-sm text-foreground">{issued.password}</code>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" className={TOUCH} onClick={copy}>
              {copied === 'ok' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied === 'ok' ? t('mailaccount.password.copied') : t('mailaccount.password.action.copy')}
            </Button>
            <Button variant="ghost" size="sm" className={TOUCH} onClick={download}>
              <Download aria-hidden="true" />
              {t('common.download')}
            </Button>
          </div>
          {copied === 'failed' ? (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              {t('mailaccount.password.copyFailed')}
            </p>
          ) : null}
        </section>
      ) : null}

      <Can perm="mailaccount:edit">
        <FormLayout onSubmit={submitIssue} className="gap-3">
          <FormGrid cols={2}>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground" htmlFor="mailaccount-password-label">
                {t('mailaccount.password.field.label')}
              </label>
              <Input
                id="mailaccount-password-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                maxLength={255}
                disabled={!account.provisioned || issue.isPending}
                placeholder={t('mailaccount.password.labelPlaceholder')}
                aria-invalid={formError ? true : undefined}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground" htmlFor="mailaccount-password-expire">
                {t('mailaccount.password.field.expireDays')}
              </label>
              <Input
                id="mailaccount-password-expire"
                value={expireDays}
                onChange={(e) => setExpireDays(e.target.value)}
                type="number"
                inputMode="numeric"
                min={0}
                max={3650}
                step={1}
                disabled={!account.provisioned || issue.isPending}
                placeholder={t('mailaccount.password.expireDaysPlaceholder')}
              />
            </div>
          </FormGrid>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" className={TOUCH} disabled={!account.provisioned || issue.isPending}>
              <KeyRound aria-hidden="true" />
              {issue.isPending ? t('mailaccount.password.issuing') : t('mailaccount.password.action.issue')}
            </Button>
            <span className="text-xs text-muted-foreground">{t('mailaccount.password.expireDaysHint')}</span>
          </div>
          {formError ? (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          ) : null}
        </FormLayout>
      </Can>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('mailaccount.password.listTitle')}</h3>

        {list.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-16 w-full rounded-lg" />
            <Skeleton className="h-16 w-full rounded-lg" />
          </div>
        ) : null}

        {list.isError ? (
          <EmptyState
            icon={<AlertTriangle className="size-6" aria-hidden="true" />}
            title={unavailable ? t('mailaccount.password.unavailableTitle') : t('mailaccount.password.loadFailed')}
            description={errorText(list.error, t('common.operateFailed'))}
            action={
              <Button variant="outline" size="sm" className={TOUCH} onClick={() => list.refetch()}>
                <RefreshCw aria-hidden="true" />
                {t('mailaccount.password.retry')}
              </Button>
            }
          />
        ) : null}

        {!list.isLoading && !list.isError && rows.length === 0 ? (
          <EmptyState
            title={t('mailaccount.password.empty')}
            description={t('mailaccount.password.emptyHint')}
          />
        ) : null}

        {!list.isLoading && !list.isError && rows.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {rows.map((row) => (
              <li
                key={row.id}
                className={cn(
                  'rounded-lg border border-border bg-card p-3',
                  row.revoked && 'border-dashed bg-muted/40',
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className={cn('flex min-w-0 flex-wrap items-center gap-2', row.revoked && 'text-muted-foreground')}>
                    <span className={cn('break-words text-sm font-medium', row.revoked && 'line-through')}>
                      {row.label || t('mailaccount.password.unnamed')}
                    </span>
                    <Badge variant={row.revoked ? 'secondary' : 'success'}>
                      {row.revoked ? t('mailaccount.password.revoked') : t('mailaccount.password.active')}
                    </Badge>
                  </div>
                  {!row.revoked ? (
                    <Can perm="mailaccount:edit">
                      <Button
                        variant="ghost"
                        size="sm"
                        className={cn(TOUCH, 'text-destructive')}
                        disabled={revokeMut.isPending}
                        onClick={() => revoke(row)}
                      >
                        <Trash2 aria-hidden="true" />
                        {t('mailaccount.password.action.revoke')}
                      </Button>
                    </Can>
                  ) : null}
                </div>

                <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-xs md:grid-cols-2">
                  <div className="flex min-w-0 gap-1.5">
                    <dt className="shrink-0 text-muted-foreground">{t('mailaccount.password.createdAt')}</dt>
                    <dd className="num break-words text-foreground">{fmt(row.createdAt, i18n.language) || '-'}</dd>
                  </div>
                  <div className="flex min-w-0 gap-1.5">
                    <dt className="shrink-0 text-muted-foreground">{t('mailaccount.password.lastUsedAt')}</dt>
                    <dd className="num break-words text-foreground">
                      {row.lastUsedAt ? fmt(row.lastUsedAt, i18n.language) : t('mailaccount.password.neverUsed')}
                    </dd>
                  </div>
                  {row.appPasswordId ? (
                    <div className="flex min-w-0 gap-1.5 md:col-span-2">
                      <dt className="shrink-0 text-muted-foreground">{t('mailaccount.password.appPasswordId')}</dt>
                      <dd className="num break-all text-foreground">{row.appPasswordId}</dd>
                    </div>
                  ) : null}
                </dl>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  )

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={t('mailaccount.password.title')}
      description={account.email}
      footer={
        <Button
          variant={issued ? 'default' : 'outline'}
          onClick={() => onOpenChange(false)}
          className={issued ? TOUCH : undefined}
        >
          {issued ? t('mailaccount.password.closeAck') : t('common.close')}
        </Button>
      }
    >
      {body}
    </ResponsiveDialog>
  )
}
