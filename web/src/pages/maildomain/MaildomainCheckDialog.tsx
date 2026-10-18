import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Gauge, Loader2, RefreshCw, ShieldCheck, XCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { EmptyState } from '@/framework/components/EmptyState'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { StatCard } from '@/framework/components/StatCard'
import { Button } from '@/framework/ui/button'
import { Skeleton } from '@/framework/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  checkItemPassed,
  checkItemRecords,
  errorText,
  useCheckMaildomain,
  type Maildomain,
  type MaildomainCheckItem,
} from './api'

/** 手机上的操作至少 44px；桌面恢复框架默认尺寸。 */
const TOUCH = 'min-h-11 min-w-11 md:min-h-0 md:min-w-0'

/** 记录类型是协议名，不翻译；未知 kind 原样显示。 */
const KIND_LABEL: Record<string, string> = {
  mx: 'MX',
  spf: 'SPF',
  dkim: 'DKIM',
  dmarc: 'DMARC',
  ptr: 'PTR',
  mtasts: 'MTA-STS',
  tlsrpt: 'TLS-RPT',
  tlsa: 'DANE/TLSA',
  smtp: 'SMTP',
  imap: 'IMAP',
}

function kindLabel(kind: string): string {
  const key = (kind ?? '').toLowerCase().replace(/[^a-z]/g, '')
  return KIND_LABEL[key] ?? kind
}

function ItemRow({ item }: { item: MaildomainCheckItem }) {
  const { t } = useTranslation()
  const passed = checkItemPassed(item)
  const records = checkItemRecords(item)
  return (
    <li
      className={cn(
        // 浅底 + 语义色：深色模式下 success/destructive 是亮色，配 /10 底仍可读
        'card-edge flex flex-col gap-2 rounded-xl border p-3 transition-colors motion-reduce:transition-none',
        passed ? 'border-success/30 bg-success/5' : 'border-destructive/40 bg-destructive/10',
      )}
    >
      <div className="flex items-start gap-2">
        {passed ? (
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            {kindLabel(item.kind)}
            {item.host ? <span className="num ms-2 text-xs font-normal text-muted-foreground">{item.host}</span> : null}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('maildomain.check.expect')}
            <span className="num ms-1 break-all text-foreground">{item.expect || '-'}</span>
          </p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
            passed ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive',
          )}
        >
          {passed ? t('maildomain.check.pass') : t('maildomain.check.missing')}
        </span>
      </div>

      {records.length > 0 ? (
        <div className="rounded-lg bg-muted p-2">
          <p className="mb-1 text-xs text-muted-foreground">{t('maildomain.check.found')}</p>
          <ul className="flex flex-col gap-1">
            {records.map((r, i) => (
              <li key={`${i}-${r.slice(0, 12)}`} className="num break-all text-xs text-foreground">
                {r}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!passed && item.hint ? (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
          <p className="min-w-0 flex-1 text-xs text-foreground">{item.hint}</p>
        </div>
      ) : null}
    </li>
  )
}

export interface MaildomainCheckDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 当前行；null 时不渲染 */
  domain: Maildomain | null
}

/**
 * 行级体检：POST /maildomains/:id/check（权限 maildomain:edit）。
 *
 * 打开时**不发请求**：一个抽屉不该触发秒级的服务器操作。先显示该行上次落库的结果
 * （checked_result 里是同一形状的物品列表），要点「开始体检」才真的查 DNS。
 * 成功后后端会写回 checked_at / check_result，所以失效列表查询，页面上那两列自己刷新。
 */
export function MaildomainCheckDialog({ open, onOpenChange, domain }: MaildomainCheckDialogProps) {
  const { t, i18n } = useTranslation()
  const check = useCheckMaildomain()
  const [failed, setFailed] = useState<string | null>(null)
  /** 体检结果只落在这一块界面里（api.ts 里 check 走 silent，不发 toast），所以靠这块常驻播报区念给屏幕阅读器。 */
  const [announce, setAnnounce] = useState('')

  /** 一次跑完的结论：项数 / 通过 / 缺失，作为 aria-live 文本 */
  const summaryText = (list: MaildomainCheckItem[]) => {
    const passed = list.filter(checkItemPassed).length
    return t('maildomain.check.announceResult', { total: list.length, passed, missing: list.length - passed })
  }

  const run = () => {
    if (!domain) return
    setFailed(null)
    // 先清空再写结论：同一批结果重复体检时文本没变化就不会被念出来
    setAnnounce('')
    check.mutate(domain.id, {
      onSuccess: (res) => setAnnounce(summaryText(res.items ?? [])),
      onError: (e) => setAnnounce(errorText(e, t('maildomain.check.failed'))),
    })
  }

  // 换域名或重开时只清错误：不自动发请求，体检由按钮决定
  useEffect(() => {
    setFailed(null)
    setAnnounce('')
  }, [open, domain?.id])

  // 优先本次结果，其次该行上次落库的 check_result（同一形状的物品列表 JSON）
  const items = useMemo<MaildomainCheckItem[]>(() => {
    const fresh = check.data?.items
    if (fresh?.length) return fresh
    const raw = domain?.checkResult
    if (!raw) return []
    try {
      const parsed: unknown = JSON.parse(raw)
      const list = Array.isArray(parsed) ? parsed : (parsed as { items?: unknown })?.items
      return Array.isArray(list) ? (list as MaildomainCheckItem[]) : []
    } catch {
      return [] // 落库的是旧格式或残缺 JSON：宁可显示「还没体检」，不猜
    }
  }, [check.data, domain])
  const fromHistory = !check.data?.items?.length && items.length > 0
  const passedCount = items.filter(checkItemPassed).length
  const missingCount = items.length - passedCount
  const passRate = items.length > 0 ? Math.round((passedCount / items.length) * 100) : 0
  // 后端体检响应只有 {items}；体检时间是落在域名行上的，所以取行数据
  const checkedAt = domain?.checkedAt ?? null
  const loading = check.isPending

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      title={t('maildomain.check.title')}
      description={domain ? `${domain.domain} · ${t('maildomain.check.dkimSelector')}: ${domain.dkimSelector || '-'}` : undefined}
      footer={
        <Button variant="outline" className={TOUCH} onClick={run} disabled={loading}>
          {loading ? <Loader2 aria-hidden="true" className="me-1 h-4 w-4 animate-spin" /> : <RefreshCw aria-hidden="true" className="me-1 h-4 w-4" />}
          {loading ? t('maildomain.check.running') : items.length ? t('maildomain.check.rerun') : t('maildomain.check.start')}
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {/* 常驻播报区：先以空文本挂载，内容变化才会被念出来（体检是秒级的服务器操作，等待与结果都得让用户知道） */}
        <p className="sr-only" aria-live="polite">
          {loading ? t('maildomain.check.running') : announce}
        </p>
        {fromHistory && !loading ? (
          <p className="text-xs text-muted-foreground">{t('maildomain.check.history')}</p>
        ) : null}
        {!domain ? null : loading && items.length === 0 ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-20 w-full rounded-xl" />
            <Skeleton className="h-16 w-full rounded-xl" />
            <Skeleton className="h-16 w-full rounded-xl" />
          </div>
        ) : null}

        {failed && !loading ? (
          <EmptyState
            icon={<XCircle className="h-6 w-6" aria-hidden="true" />}
            title={t('maildomain.check.failedTitle')}
            description={failed}
            action={
              <Button variant="outline" size="sm" className={TOUCH} onClick={run}>
                <RefreshCw aria-hidden="true" />
                {t('maildomain.check.retry')}
              </Button>
            }
          />
        ) : null}

        {!failed && !loading && items.length === 0 ? (
          <EmptyState
            icon={<ShieldCheck className="h-6 w-6" aria-hidden="true" />}
            title={t('maildomain.check.empty')}
            description={t('maildomain.check.emptyHint')}
          />
        ) : null}

        {items.length > 0 ? (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatCard title={t('maildomain.check.total')} value={items.length} icon={<ShieldCheck className="h-4 w-4" aria-hidden="true" />} />
            <StatCard title={t('maildomain.check.passCount')} value={passedCount} icon={<CheckCircle2 className="h-4 w-4" aria-hidden="true" />} />
            <StatCard title={t('maildomain.check.missingCount')} value={missingCount} icon={<XCircle className="h-4 w-4" aria-hidden="true" />} />
            <StatCard
              title={t('maildomain.check.passRate')}
              value={`${passRate}%`}
              progress={passRate}
              icon={<Gauge className="h-4 w-4" aria-hidden="true" />}
            />
          </div>
        ) : null}

        {items.length > 0 ? (
          <ul className="flex flex-col gap-3 animate-in fade-in slide-in-from-bottom-2 duration-300 motion-reduce:animate-none">
            {items.map((item, i) => (
              <ItemRow key={`${item.kind}-${item.host}-${i}`} item={item} />
            ))}
          </ul>
        ) : null}

        {checkedAt ? (
          <p className="num text-xs text-muted-foreground">
            {t('maildomain.check.checkedAt')}:{' '}
            {new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(checkedAt))}
          </p>
        ) : null}
      </div>
    </ResponsiveDialog>
  )
}
