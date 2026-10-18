import { useState } from 'react'
import { Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { DataTable, type Column } from '@/framework/components/DataTable'
import { FilterBar } from '@/framework/components/FilterBar'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { cn } from '@/lib/utils'
import { useDeleteMaildomains, useMaildomainList, type Maildomain, type MaildomainQuery } from './api'
import { parseStoredCheckResult, summarizeCheckItems } from './checkResult'
import { MaildomainCheckDialog } from './MaildomainCheckDialog'
import { MaildomainFormDialog } from './MaildomainFormDialog'

/** 手机上行内操作至少 44px 见方；桌面（md 以上）回到框架默认尺寸。 */
const TOUCH = 'min-h-11 min-w-11 md:min-h-0 md:min-w-0'

function fmt(v: string | null, lang: string, withTime: boolean) {
  if (!v) return ''
  const d = new Date(v.length === 10 ? v + 'T00:00:00' : v.replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return v
  return new Intl.DateTimeFormat(lang, withTime
    ? { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
    : { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

export default function MaildomainPage() {
  const { t, i18n } = useTranslation()
  const confirm = useConfirm()
  const [draft, setDraft] = useState<MaildomainQuery>({})
  const [filters, setFilters] = useState<MaildomainQuery>({})
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const { data, isLoading } = useMaildomainList({ ...filters, page, pageSize })
  const remove = useDeleteMaildomains()
  const [selected, setSelected] = useState<string[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Maildomain | null>(null)
  // 体检抽屉只记 id：后端会把 checkedAt / checkResult 写回该行，列表刷新后抽屉跟着显示新值
  const [checkRow, setCheckRow] = useState<Maildomain | null>(null)
  const [checkOpen, setCheckOpen] = useState(false)

  const checkDomain = (data?.list ?? []).find((x) => x.id === checkRow?.id) ?? checkRow

  const openForm = (row: Maildomain | null) => {
    setEditing(row)
    setFormOpen(true)
  }

  const onDelete = async (ids: string[]) => {
    if (!(await confirm({ destructive: true, description: t('common.deleteConfirm') }))) return
    try {
      await remove.mutateAsync(ids)
      setSelected((s) => s.filter((x) => !ids.includes(x)))
      toast.success(t('common.operateSuccess'))
    } catch {
      toast.error(t('common.operateFailed'))
    }
  }

  const columns: Column<Maildomain>[] = [
    {
      key: 'domain',
      title: t('maildomain.field.domain'),
      mobile: 'title',
    },
    {
      key: 'dkimSelector',
      title: t('maildomain.field.dkimSelector'),
      mobile: 'sub',
    },
    {
      key: 'checkedAt',
      title: t('maildomain.field.checkedAt'),
      render: (r) => <span className="num">{fmt(r.checkedAt, i18n.language, true)}</span>,
    },
    {
      key: 'checkResult',
      title: t('maildomain.field.checkResult'),
      mobile: 'hidden',
      /**
       * check_result 在后端就是一整坨 JSON 文本（service.go 把 dnscheck 的条目原样落库）。
       * 以前这一列把它原样印出来：手机上一屏全是转义引号，什么都读不出来。
       * 现在按后端的 found 汇总成「几项过 / 共几项」，逐条细节在体检抽屉里看。
       */
      render: (r) => {
        const parsed = parseStoredCheckResult(r.checkResult)
        if (!parsed || parsed.length === 0) return <span className="text-muted-foreground">{t('maildomain.check.noStored')}</span>
        const s = summarizeCheckItems(parsed)
        return (
          <span className={cn('num', s.missing === 0 ? 'text-success' : 'text-foreground')}>
            {t('maildomain.check.columnSummary', { passed: s.passed, total: s.total })}
          </span>
        )
      },
    },
    {
      key: 'remark',
      title: t('maildomain.field.remark'),
      mobile: 'hidden',
      render: (r) => <span className="line-clamp-2 max-w-sm">{r.remark}</span>,
    },
  ]

  return (
    <PageContainer>
      <PageHeader
        title={t('maildomain.menu')}
        description={t('maildomain.description')}
        actions={
          <Can perm="maildomain:edit">
            <Button onClick={() => openForm(null)}>
              <Plus aria-hidden="true" />
              {t('maildomain.action.add')}
            </Button>
          </Can>
        }
      />

      <FilterBar
        onSearch={() => {
          setFilters(draft)
          setPage(1)
          setSelected([])
        }}
        onReset={() => {
          setDraft({})
          setFilters({})
          setPage(1)
          setSelected([])
        }}
      >
        <Input
          className="md:w-56"
          value={draft.keyword ?? ''}
          onChange={(e) => setDraft((d) => ({ ...d, keyword: e.target.value }))}
          placeholder={t('maildomain.searchPlaceholder')}
          aria-label={t('common.keyword')}
        />
      </FilterBar>

      <DataTable
        columns={columns}
        data={data?.list ?? []}
        rowKey="id"
        loading={isLoading}
        columnSettingsKey="maildomain-list"
        pagination={{
          page,
          pageSize,
          total: data?.total ?? 0,
          onChange: (p, s) => {
            setPage(p)
            setPageSize(s)
          },
        }}
        selection={{ selected, onChange: setSelected }}
        batchActions={(ids) => (
          <Can perm="maildomain:delete">
            <Button variant="destructive" size="sm" className={TOUCH} onClick={() => onDelete(ids)}>
              <Trash2 aria-hidden="true" />
              {t('common.delete')}
            </Button>
          </Can>
        )}
        emptyText={t('maildomain.empty')}
        rowActions={(r) => (
          <>
            <Can perm="maildomain:edit">
              <Button
                variant="outline"
                size="sm"
                className={cn(TOUCH, 'gap-1')}
                onClick={() => {
                  setCheckRow(r)
                  setCheckOpen(true)
                }}
              >
                <ShieldCheck aria-hidden="true" />
                {t('maildomain.action.check')}
                {/* 每行都叫「体检」，屏幕阅读器要能听出查的是哪个域名 */}
                <span className="sr-only">{r.domain}</span>
              </Button>
            </Can>
            <Can perm="maildomain:edit">
              <Button
                variant="ghost"
                size="icon"
                className={TOUCH}
                aria-label={t('maildomain.a11y.editRow', { domain: r.domain })}
                onClick={() => openForm(r)}
              >
                <Pencil aria-hidden="true" />
              </Button>
            </Can>
            <Can perm="maildomain:delete">
              <Button
                variant="ghost"
                size="icon"
                className={cn(TOUCH, 'text-destructive')}
                aria-label={t('maildomain.a11y.deleteRow', { domain: r.domain })}
                onClick={() => onDelete([r.id])}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </Can>
          </>
        )}
      />

      <MaildomainFormDialog open={formOpen} onOpenChange={setFormOpen} editing={editing} />

      <MaildomainCheckDialog open={checkOpen} onOpenChange={setCheckOpen} domain={checkDomain} />
    </PageContainer>
  )
}
