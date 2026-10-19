import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, FileClock, Gauge, Loader2, SearchX, ShieldCheck, XCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { EmptyState } from '@/framework/components/EmptyState'
import { StatCard } from '@/framework/components/StatCard'
import { Button } from '@/framework/ui/button'
import { Skeleton } from '@/framework/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  checkItemPassed,
  checkItemRecords,
  checkMaildomain,
  formatReceivedAt,
  useMaildomainOptions,
  type DomainCheckItem,
  type DomainCheckResponse,
} from './api';
import { parseStoredCheckResult } from '../maildomain/api'

const KIND_LABEL: Record<string, string> = {
  mx: 'MX',
  spf: 'SPF',
  dkim: 'DKIM',
  dmarc: 'DMARC',
  ptr: 'PTR',
  mtasts: 'MTA-STS',
  tlsa: 'DANE/TLSA',
  smtp: 'SMTP',
  imap: 'IMAP',
}

function kindLabel(kind: string): string {
  const key = (kind ?? '').toLowerCase().replace(/[^a-z]/g, '')
  return KIND_LABEL[key] ?? kind
}

function ItemRow({ item }: { item: DomainCheckItem }) {
  const { t } = useTranslation()
  const passed = checkItemPassed(item)
  const records = checkItemRecords(item)
  return (
    <li
      className={cn(
        // 浅底 + 语义色文字：深色模式下 success/destructive 是亮色，配 /10 底仍可读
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
            {t('mail.check.expect')}
            <span className="num ms-1 break-all text-foreground">{item.expect || '-'}</span>
          </p>
        </div>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
            passed ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive',
          )}
        >
          {passed ? t('mail.check.pass') : t('mail.check.missing')}
        </span>
      </div>

      {records.length > 0 ? (
        <div className="rounded-lg bg-muted p-2">
          <p className="mb-1 text-xs text-muted-foreground">{t('mail.check.found')}</p>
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

/**
 * 域体检结果展示：POST /maildomains/:id/check。
 * items[{kind,host,expect,found,records,hint}] → 通过 / 缺失清单；手机单列。
 */
export default function DomainCheckPage() {
  const { t, i18n } = useTranslation()
  const domains = useMaildomainOptions()
  const [domainId, setDomainId] = useState<string>('')
  const [result, setResult] = useState<DomainCheckResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const options = domains.data?.list ?? []

  // 只有一个域时直接选中，省一次点击
  useEffect(() => {
    if (!domainId && (domains.data?.list?.length ?? 0) === 1) setDomainId(domains.data!.list[0].id)
  }, [domains.data, domainId])

  // 选中域的"上次结果"：后端把 []dnscheck.Item 原样存在 check_result 里，
  // 读取侧是 checkResult.ts 的 parseStoredCheckResult（解析不了就返回 null，绝不猜）。
  const selected = options.find((o) => o.id === domainId)
  const stored = useMemo(() => parseStoredCheckResult(selected?.checkResult ?? ''), [selected])

  const run = async () => {
    if (!domainId) {
      toast.error(t('mail.check.needDomain'))
      return
    }
    setLoading(true)
    setError(false)
    try {
      setResult(await checkMaildomain(domainId))
    } catch {
      setError(true)
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  // 刚跑完的用刚跑的；没跑过就显示落库的上次结果（两者的项形状相同，都是 dnscheck.Item）
  const items = useMemo(() => result?.items ?? stored ?? [], [result, stored])
  const passedCount = items.filter(checkItemPassed).length
  const missingCount = items.length - passedCount
  const passRate = items.length > 0 ? Math.round((passedCount / items.length) * 100) : 0

  // 按记录类型汇总（MX / SPF / DKIM / DMARC …）：同一类可能有多条 host 记录
  const kindSummary = useMemo(() => {
    const map = new Map<string, { label: string; pass: number; total: number }>()
    for (const it of items) {
      const label = kindLabel(it.kind)
      const cur = map.get(label) ?? { label, pass: 0, total: 0 }
      cur.total += 1
      if (checkItemPassed(it)) cur.pass += 1
      map.set(label, cur)
    }
    return [...map.values()]
  }, [items])

  return (
    <PageContainer>
      <PageHeader title={t('mail.check.menu')} description={t('mail.check.description')} />

      <div className="glass tech-grid flex flex-col gap-3 rounded-xl p-3">
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-xs font-medium text-muted-foreground">{t('mail.check.domain')}</p>

          {domains.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-11 w-full rounded-lg" />
              <Skeleton className="h-11 w-full rounded-lg" />
            </div>
          ) : null}

          {!domains.isLoading && options.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('mail.check.noDomains')}</p>
          ) : null}

          {/* 不用下拉：手机与无头浏览器都能直接点选，选项一屏可见 */}
          {!domains.isLoading && options.length > 0 ? (
            <fieldset className="min-w-0">
              <legend className="sr-only">{t('mail.check.domain')}</legend>
              <div className="flex max-h-56 flex-col gap-2 overflow-y-auto pe-1">
                {options.map((d) => {
                  const active = d.id === domainId
                  return (
                    <label
                      key={d.id}
                      className={cn(
                        'card-edge flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors motion-reduce:transition-none',
                        active ? 'border-primary bg-primary/10 text-foreground' : 'border-border bg-card text-foreground hover:bg-muted',
                      )}
                    >
                      <input
                        type="radio"
                        name="mail-check-domain"
                        value={d.id}
                        checked={active}
                        onChange={() => {
                          setDomainId(d.id)
                          // 旧结果只属于旧域名：不清掉的话，切过去看到的还是上一个域的体检结论
                          setResult(null)
                        }}
                        className="size-5 shrink-0 accent-primary"
                      />
                      <span className="num min-w-0 break-all">{d.domain}</span>
                      {active ? <CheckCircle2 className="ms-auto size-4 shrink-0 text-primary" aria-hidden="true" /> : null}
                    </label>
                  )
                })}
              </div>
            </fieldset>
          ) : null}
        </div>

        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          {/* 体检会落库并打外部 DNS，走 maildomain:edit；只有 maildomain:list 的角色不能重跑。
              注意：历史结果（check_result/checked_at）后端已经存了，但这个页面**还没读它**，
              所以 readOnly 文案只承诺"不能重跑"，不承诺"能看上次结果"——那是句没兑现的话。 */}
          <Can
            perm="maildomain:edit"
            fallback={<span className="text-xs text-muted-foreground">{t('mail.check.readOnly')}</span>}
          >
            <Button type="button" className="min-h-11 w-full md:w-auto" onClick={() => void run()} disabled={loading || !domainId}>
              {loading ? <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden="true" /> : <SearchX className="me-1 h-4 w-4" aria-hidden="true" />}
              {t('mail.check.run')}
            </Button>
          </Can>
          <span className="text-xs text-muted-foreground">{domainId ? t('mail.check.selected') : t('mail.check.selectHint')}</span>
        </div>
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          {t('mail.check.failed')}
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <FileClock className="h-4 w-4" aria-hidden="true" />
          {result
            ? t('mail.check.justNow')
            : selected?.checkedAt
              ? t('mail.check.storedNotice', { time: formatReceivedAt(selected.checkedAt, i18n.language) })
              : t('mail.check.storedNoTime')}
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <StatCard title={t('mail.check.total')} value={items.length} icon={<ShieldCheck className="h-4 w-4" aria-hidden="true" />} />
          <StatCard title={t('mail.check.passCount')} value={passedCount} icon={<CheckCircle2 className="h-4 w-4" aria-hidden="true" />} />
          <StatCard title={t('mail.check.missingCount')} value={missingCount} icon={<XCircle className="h-4 w-4" aria-hidden="true" />} />
          <StatCard
            title={t('mail.check.passRate')}
            value={`${passRate}%`}
            progress={passRate}
            icon={<Gauge className="h-4 w-4" aria-hidden="true" />}
          />
        </div>
      ) : null}

      {kindSummary.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {kindSummary.map((k) => {
            const ok = k.pass === k.total
            return (
              <span
                key={k.label}
                className={cn(
                  'flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors motion-reduce:transition-none',
                  ok ? 'border-success/40 bg-success/10 text-success' : 'border-destructive/40 bg-destructive/10 text-destructive',
                )}
              >
                <span className="font-medium">{k.label}</span>
                <span className="num">
                  {k.pass}/{k.total}
                </span>
              </span>
            )
          })}
        </div>
      ) : null}

      {items.length > 0 ? (
        <ul className="flex flex-col gap-3 animate-in fade-in slide-in-from-bottom-2 duration-300 motion-reduce:animate-none">
          {items.map((item, i) => (
            <ItemRow key={`${item.kind}-${item.host}-${i}`} item={item} />
          ))}
        </ul>
      ) : (
        <EmptyState
          icon={<SearchX className="h-6 w-6" aria-hidden="true" />}
          title={t('mail.check.empty')}
          description={t('mail.check.emptyHint')}
        />
      )}
    </PageContainer>
  )
}
