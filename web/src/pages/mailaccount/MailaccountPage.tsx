import { useState } from 'react'
import { AtSign, KeyRound, Pencil, Plus, Trash2, Zap } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { DataTable, type Column } from '@/framework/components/DataTable'
import { FilterBar } from '@/framework/components/FilterBar'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { RemoteSelect } from '@/framework/components/RemoteSelect'
import { Badge } from '@/framework/ui/badge'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { cn } from '@/lib/utils'
import {
  errorText,
  useDeleteMailaccounts,
  useMailaccountList,
  useProvisionMailaccount,
  type Mailaccount,
  type MailaccountQuery,
} from './api'
import { MailaccountFormDialog } from './MailaccountFormDialog'
import { MailaccountAliasDialog } from './MailaccountAliasDialog'
import { MailaccountPasswordDialog } from './MailaccountPasswordDialog'

/** 手机上行操作至少 44px 见方；桌面（md 以上）回到框架默认尺寸。 */
const TOUCH = 'min-h-11 min-w-11 md:min-h-0 md:min-w-0'

function fmt(v: string | null, lang: string, withTime: boolean) {
  if (!v) return ''
  const d = new Date(v.length === 10 ? v + 'T00:00:00' : v.replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return v
  return new Intl.DateTimeFormat(lang, withTime
    ? { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
    : { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

export default function MailaccountPage() {
  const { t, i18n } = useTranslation()
  const confirm = useConfirm()
  const [draft, setDraft] = useState<MailaccountQuery>({})
  const [filters, setFilters] = useState<MailaccountQuery>({})
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const { data, isLoading } = useMailaccountList({ ...filters, page, pageSize })
  const remove = useDeleteMailaccounts()
  const provision = useProvisionMailaccount()
  const [selected, setSelected] = useState<string[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Mailaccount | null>(null)
  // 口令抽屉记 id，行数据从最新列表里取（开通后要能立刻看到 provisioned=true）
  const [passwordRow, setPasswordRow] = useState<Mailaccount | null>(null)
  const [passwordOpen, setPasswordOpen] = useState(false)
  // 别名抽屉同样只记 id，行数据取最新列表
  const [aliasRow, setAliasRow] = useState<Mailaccount | null>(null)
  const [aliasOpen, setAliasOpen] = useState(false)

  const rows = data?.list ?? []
  const passwordAccount = rows.find((x) => x.id === passwordRow?.id) ?? passwordRow
  const aliasAccount = rows.find((x) => x.id === aliasRow?.id) ?? aliasRow

  const openForm = (row: Mailaccount | null) => {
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

  /** 开通：确认 → provision → 成功刷新列表；失败把后端 message 原样显示（503 时框架不弹 toast，见 http.ts）。 */
  const onProvision = async (row: Mailaccount) => {
    const ok = await confirm({
      title: t('mailaccount.action.provision'),
      description: t('mailaccount.provisionConfirm', { email: row.email }),
    })
    if (!ok) return
    try {
      await provision.mutateAsync(row.id)
      toast.success(t('mailaccount.provisionSuccess'))
    } catch (e) {
      toast.error(errorText(e, t('mailaccount.provisionFailed')))
    }
  }

  const columns: Column<Mailaccount>[] = [
    {
      key: 'email',
      title: t('mailaccount.field.email'),
      mobile: 'title',
    },
    {
      key: 'provisioned',
      title: t('mailaccount.field.provisioned'),
      mobile: 'sub',
      render: (r) => (
        <Badge variant={r.provisioned ? 'success' : 'secondary'}>
          {r.provisioned ? t('mailaccount.provisioned.yes') : t('mailaccount.provisioned.no')}
        </Badge>
      ),
    },
    {
      key: 'userId',
      title: t('mailaccount.field.userId'),
      // 后端 View.userId 是 idgen.ID，未关联用户时序列化为 "0"（不是空串），这里要把 0 显示成占位符
      render: (r) => <span className="num text-muted-foreground">{r.userId && r.userId !== '0' ? r.userId : '-'}</span>,
    },
    {
      key: 'displayName',
      title: t('mailaccount.field.displayName'),
      mobile: 'sub',
    },
    {
      key: 'quotaMb',
      title: t('mailaccount.field.quotaMb'),
    },
    {
      key: 'status',
      title: t('mailaccount.field.status'),
    },
    {
      key: 'lastSyncAt',
      title: t('mailaccount.field.lastSyncAt'),
      render: (r) => <span className="num">{fmt(r.lastSyncAt, i18n.language, true)}</span>,
    },
  ]

  return (
    <PageContainer>
      <PageHeader
        title={t('mailaccount.menu')}
        description={t('mailaccount.description')}
        actions={
          <Can perm="mailaccount:edit">
            <Button onClick={() => openForm(null)}>
              <Plus aria-hidden="true" />
              {t('mailaccount.action.add')}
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
          placeholder={t('mailaccount.searchPlaceholder')}
          aria-label={t('common.keyword')}
        />
        {/* 「按用户筛」读的是内置的 /users，那条路由要 user:list（modules/system/user/module.go:30）。
            只有邮箱权限的人在这里看不到这个下拉框——以前它无条件渲染，mock 里一切正常，
            真机上每次打开筛选条都吃一发 403。 */}
        <Can perm="user:list">
          <RemoteSelect className="md:w-44" url="/users" labelKey="nickname" placeholder={t('mailaccount.field.userId')} value={draft.userId as string | undefined} onChange={(v) => setDraft((d) => ({ ...d, userId: v }))} />
        </Can>
      </FilterBar>

      <DataTable
        columns={columns}
        data={rows}
        rowKey="id"
        loading={isLoading}
        columnSettingsKey="mailaccount-list"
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
          <Can perm="mailaccount:delete">
            <Button variant="destructive" size="sm" className={TOUCH} onClick={() => onDelete(ids)}>
              <Trash2 aria-hidden="true" />
              {t('common.delete')}
            </Button>
          </Can>
        )}
        emptyText={t('mailaccount.empty')}
        rowActions={(r) => (
          <>
            {!r.provisioned ? (
              <Can perm="mailaccount:edit">
                <Button
                  variant="outline"
                  size="sm"
                  className={cn(TOUCH, 'gap-1')}
                  disabled={provision.isPending}
                  onClick={() => onProvision(r)}
                >
                  <Zap aria-hidden="true" />
                  {t('mailaccount.action.provision')}
                  {/* 每行的按钮文字都一样，屏幕阅读器需要听到是本行的哪个邮箱 */}
                  <span className="sr-only">{r.email}</span>
                </Button>
              </Can>
            ) : null}
            <Can perm="mailaccount:list">
              <Button
                variant="ghost"
                size="sm"
                className={cn(TOUCH, 'gap-1')}
                onClick={() => {
                  setAliasRow(r)
                  setAliasOpen(true)
                }}
              >
                <AtSign aria-hidden="true" />
                {t('mailaccount.action.aliases')}
                <span className="sr-only">{r.email}</span>
              </Button>
            </Can>
            <Can perm="mailaccount:edit">
              <Button
                variant="ghost"
                size="sm"
                className={cn(TOUCH, 'gap-1')}
                onClick={() => {
                  setPasswordRow(r)
                  setPasswordOpen(true)
                }}
              >
                <KeyRound aria-hidden="true" />
                {t('mailaccount.action.passwords')}
                <span className="sr-only">{r.email}</span>
              </Button>
            </Can>
            <Can perm="mailaccount:edit">
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('mailaccount.a11y.editRow', { email: r.email })}
                className={TOUCH}
                onClick={() => openForm(r)}
              >
                <Pencil aria-hidden="true" />
              </Button>
            </Can>
            <Can perm="mailaccount:delete">
              <Button
                variant="ghost"
                size="icon"
                className={cn(TOUCH, 'text-destructive')}
                aria-label={t('mailaccount.a11y.deleteRow', { email: r.email })}
                onClick={() => onDelete([r.id])}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </Can>
          </>
        )}
      />

      <MailaccountFormDialog open={formOpen} onOpenChange={setFormOpen} editing={editing} />

      <MailaccountPasswordDialog
        open={passwordOpen}
        onOpenChange={setPasswordOpen}
        account={passwordAccount}
        onProvision={onProvision}
        provisioning={provision.isPending}
      />

      <MailaccountAliasDialog
        open={aliasOpen}
        onOpenChange={setAliasOpen}
        account={aliasAccount}
        onProvision={onProvision}
        provisioning={provision.isPending}
      />
    </PageContainer>
  )
}
