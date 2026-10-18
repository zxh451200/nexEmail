import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, AtSign, RefreshCw, Trash2, Zap } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { EmptyState } from '@/framework/components/EmptyState'
import { FormLayout } from '@/framework/components/FormLayout'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Badge } from '@/framework/ui/badge'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Skeleton } from '@/framework/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  errorText,
  isServiceUnavailable,
  useAddMailaccountAlias,
  useDeleteMailaccountAlias,
  useMailaccountAliases,
  type Mailaccount,
  type MailaccountAlias,
} from './api'

/** 手机上的行内操作至少 44px；桌面恢复框架默认尺寸。 */
const TOUCH = 'min-h-11 min-w-11 md:min-h-0 md:min-w-0'

/** 与后端 model.go 的 domainOf 同形：恰好一个 @ 且左右非空才取到域。只用来做提示文案。 */
function domainOf(email: string): string {
  const parts = email.toLowerCase().trim().split('@')
  if (parts.length !== 2) return ''
  const [local, domain] = parts
  return local && domain ? domain : ''
}

export interface MailaccountAliasDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 当前行；null 时不渲染 */
  account: Mailaccount | null
  /** 抽屉里也能直接发起开通（复用页面的确认 + 提示逻辑） */
  onProvision: (account: Mailaccount) => void
  provisioning?: boolean
}

/**
 * 别名面板：GET/POST/DELETE /mailaccounts/:id/aliases。
 * 校验一律以后端返回为准（同域、完整地址、不等于主地址、不重复、先推上游才落库），
 * 这里只把规则写成前置提示，不自己实现第二套判定。
 */
export function MailaccountAliasDialog({
  open,
  onOpenChange,
  account,
  onProvision,
  provisioning,
}: MailaccountAliasDialogProps) {
  const { t } = useTranslation()
  const confirm = useConfirm()
  const accountId = open ? account?.id : undefined
  const list = useMailaccountAliases(accountId)
  const add = useAddMailaccountAlias()
  const removeMut = useDeleteMailaccountAlias()

  const [value, setValue] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const aliasInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setValue('')
    setFormError(null)
  }, [open, accountId])

  // 手机分支（vaul Drawer）默认不接管初始焦点（autoFocus=false 时 preventDefault），
  // 桌面分支 Radix 已聚焦第一个可输入控件，这里补上同一个输入框。
  useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => aliasInputRef.current?.focus({ preventScroll: true }), 0)
    return () => window.clearTimeout(id)
  }, [open])

  const domain = useMemo(() => domainOf(account?.email ?? ''), [account?.email])

  if (!account) return null

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const alias = value.trim()
    if (!alias) {
      setFormError(t('mailaccount.alias.required'))
      return
    }
    setFormError(null)
    try {
      await add.mutateAsync({ accountId: account.id, alias })
      setValue('')
      toast.success(t('mailaccount.alias.addSuccess'))
    } catch (err) {
      // 后端 message 原样显示：只有它知道是域名不符还是上游没推成功
      setFormError(errorText(err, t('mailaccount.alias.addFailed')))
    }
  }

  const onDelete = async (row: MailaccountAlias) => {
    const ok = await confirm({
      destructive: true,
      title: t('mailaccount.alias.action.delete'),
      description: t('mailaccount.alias.deleteConfirm', { alias: row.alias }),
    })
    if (!ok) return
    try {
      await removeMut.mutateAsync({ accountId: account.id, aliasId: row.id })
      toast.success(t('mailaccount.alias.deleteSuccess'))
    } catch (err) {
      toast.error(errorText(err, t('mailaccount.alias.deleteFailed')))
    }
  }

  const rows = list.data ?? []
  const unavailable = list.isError && isServiceUnavailable(list.error)

  const body = (
    <div className="flex flex-col gap-4">
      {!account.provisioned ? (
        <div className="card-edge rounded-lg border border-border bg-muted p-3">
          <p className="flex items-start gap-2 text-sm text-foreground">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t('mailaccount.alias.notProvisioned')}</span>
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

      <Can perm="mailaccount:edit">
        <FormLayout onSubmit={submit} className="gap-3">
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground" htmlFor="mailaccount-alias-new">
              {t('mailaccount.alias.field.alias')}
            </label>
            <div className="flex flex-col gap-2 md:flex-row md:items-center">
              {/* 不用 type=email：浏览器原生的地址校验会抢在后端之前拦下输入，这里一律让后端判 */}
              <Input
                id="mailaccount-alias-new"
                ref={aliasInputRef}
                className="md:flex-1"
                type="text"
                inputMode="email"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                maxLength={255}
                disabled={!account.provisioned || add.isPending}
                placeholder={domain ? `ops@${domain}` : t('mailaccount.alias.placeholder')}
                aria-required="true"
                aria-invalid={formError ? true : undefined}
                aria-describedby={
                  formError ? 'mailaccount-alias-rules mailaccount-alias-error' : 'mailaccount-alias-rules'
                }
              />
              <Button
                type="submit"
                size="sm"
                className={cn(TOUCH, 'shrink-0')}
                disabled={!account.provisioned || add.isPending}
              >
                <AtSign aria-hidden="true" />
                {add.isPending ? t('mailaccount.alias.adding') : t('mailaccount.alias.action.add')}
              </Button>
            </div>
            <p id="mailaccount-alias-rules" className="text-xs text-muted-foreground">
              {t('mailaccount.alias.rules', { domain: domain || '-' })}
            </p>
          </div>
          {formError ? (
            <p id="mailaccount-alias-error" role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          ) : null}
        </FormLayout>
      </Can>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('mailaccount.alias.listTitle')}</h3>

        {list.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-14 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
          </div>
        ) : null}

        {list.isError ? (
          <EmptyState
            icon={<AlertTriangle className="size-6" aria-hidden="true" />}
            title={unavailable ? t('mailaccount.alias.unavailableTitle') : t('mailaccount.alias.loadFailed')}
            description={errorText(list.error, t('common.operateFailed'))}
            action={
              <Button variant="outline" size="sm" className={TOUCH} onClick={() => list.refetch()}>
                <RefreshCw aria-hidden="true" />
                {t('mailaccount.alias.retry')}
              </Button>
            }
          />
        ) : null}

        {!list.isLoading && !list.isError && rows.length === 0 ? (
          <EmptyState
            icon={<AtSign className="size-6" aria-hidden="true" />}
            title={t('mailaccount.alias.empty')}
            description={t('mailaccount.alias.emptyHint')}
          />
        ) : null}

        {!list.isLoading && !list.isError && rows.length > 0 ? (
          <ul className="flex flex-col gap-2 animate-in fade-in duration-200 motion-reduce:animate-none">
            {rows.map((row) => (
              <li
                key={row.id}
                className="card-edge flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 transition-colors motion-reduce:transition-none"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <AtSign className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="num min-w-0 break-all text-sm font-medium text-foreground">{row.alias}</span>
                  <Badge variant="secondary">{t('mailaccount.alias.badge')}</Badge>
                </div>
                <Can perm="mailaccount:edit">
                  <Button
                    variant="ghost"
                    size="sm"
                    className={cn(TOUCH, 'text-destructive')}
                    disabled={removeMut.isPending}
                    onClick={() => onDelete(row)}
                  >
                    <Trash2 aria-hidden="true" />
                    {t('mailaccount.alias.action.delete')}
                    {/* 每一行都叫「删除」，屏幕阅读器要能听出删的是哪个别名 */}
                    <span className="sr-only">{row.alias}</span>
                  </Button>
                </Can>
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
      title={t('mailaccount.alias.title')}
      description={account.email}
      footer={
        <Button variant="outline" className={TOUCH} onClick={() => onOpenChange(false)}>
          {t('common.close')}
        </Button>
      }
    >
      {body}
    </ResponsiveDialog>
  )
}
