import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlarmClock, AlertOctagon, Archive, CheckCheck, Clock, CornerDownRight, Folder, Inbox, MailOpen, MailX, Plus, RefreshCw, Search, Star, Trash2, X } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { DataTable, type Column } from '@/framework/components/DataTable'
import { EmptyState } from '@/framework/components/EmptyState'
import { FilterBar } from '@/framework/components/FilterBar'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { useIsMobile } from '@/framework/hooks/use-mobile'
import { cn } from '@/lib/utils'
import {
  accountIdFromSession,
  applyKeywords,
  chooseMailAccount,
  dataPlaneFailureText,
  deliverySummary,
  displayNameOf,
  formatBytes,
  formatReceivedAt,
  type SnoozeItem,
  isFlagged,
  isUnread,
  KW_SEEN,
  reasonKey,
  roleKeyOfMailbox,
  sessionHasCapability,
  snippetFrom,
  storedAccountId,
  storeAccountId,
  useJmapSession,
  useMailAccounts,
  type DataPlaneErrorLike,
  type Email,
  type Id,
  type Mailbox,
} from './api'
import {
  EMAIL_LIST_PROPERTIES,
  destroyEmails,
  getIdentities,
  CAP_VACATION,
  emailChanges,
  fetchEmailBody,
  flaggedPatch,
  getMailboxes,
  getEmails,
  getThreads,
  mailboxChanges,
  moveEmails,
  queryEmails,
  seenPatch,
  sendFromDraft,
  setEmailKeywords,
  setEmailMailboxes,
  POLL_INTERVAL_MS,
  type KeywordsPatch,
  type SetResponseLike,
} from './jmap'
import { changesFound } from './changes'
import { buildQuickReplyPayload } from './quickreply'
import { mailKeyAction, toggledSeen } from './keyboard'
import { draggedSelection, rangeSelection } from './selection'
import { failedUpdateIds, unreadDeltaByMailbox } from './keywords'
import { subtreeScopeIds } from './folders'
import { hasHit, splitHighlight } from './highlight'
import { probeTokenFrom, searchIndexVerdict } from './searchprobe'
import type { ThreadEmailInput, ThreadRow } from './threads'
import { buildThreadTrees, threadRows } from './threads'
import ReaderView from './ReaderView'
import Composer, { type ComposerSeed } from './Composer'
import ScheduledDialog from './ScheduledDialog'
import SnoozeDialog from './SnoozeDialog'
import SnoozeListDialog from './SnoozeListDialog'
import OooCard from './OooCard'
import MailboxManager from './MailboxManager'

interface Filters {
  keyword: string
  from: string
  unreadOnly: boolean
  hasAttachment: boolean
  after: string
  before: string
}

const EMPTY_FILTERS: Filters = { keyword: '', from: '', unreadOnly: false, hasAttachment: false, after: '', before: '' }

const PAGE_SIZE = 30

/**
 * 摘要列的字符上限。数据来自服务器给的 `preview`（它自己已经截过前缀），
 * 这里再按字符收一次保证行宽可控；界面另有 `line-clamp-1` 兜视觉宽度。
 */
const LIST_SNIPPET_CHARS = 120


function MenuAction({
  icon,
  label,
  onClick,
  destructive,
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  destructive?: boolean
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={cn(
        'flex min-h-10 w-full items-center gap-2 rounded-lg px-3 text-start text-sm transition-colors motion-reduce:transition-none hover:bg-muted',
        destructive ? 'text-destructive' : 'text-foreground',
      )}
    >
      <span className="shrink-0" aria-hidden="true">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  )
}

function MailboxRail({
  mailboxes,
  activeId,
  loading,
  onSelect,
  accountId,
  onChanged,
  onDropEmail,
}: {
  mailboxes: Mailbox[]
  activeId: Id | null
  loading: boolean
  onSelect: (id: Id) => void
  accountId: Id | null
  onChanged: () => void
  onDropEmail?: (ids: string[], mailboxId: Id) => void
}) {
  const { t } = useTranslation()
  const [dropTarget, setDropTarget] = useState<Id | null>(null)
  if (loading && mailboxes.length === 0) {
    return (
      <div className="flex flex-col gap-1 p-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-10 animate-pulse rounded-lg border-s-2 border-transparent bg-muted/70" />
        ))}
      </div>
    )
    }
  return (
    <nav aria-label={t('mail.nav.mailboxes')} className="flex flex-col gap-1 p-2">
      <p className="px-2 pt-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{t('mail.nav.mailboxes')}</p>
      {mailboxes.map((mb) => {
        const active = mb.id === activeId
        const roleKey = roleKeyOfMailbox(mb)
        const unread = mb.unreadEmails ?? 0
        return (
          <button
            key={mb.id}
            type="button"
            onClick={() => onSelect(mb.id)}
            aria-current={active ? 'page' : undefined}
            onDragOver={(e) => {
              if (!onDropEmail) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              setDropTarget(mb.id)
            }}
            onDragLeave={() => setDropTarget((cur) => (cur === mb.id ? null : cur))}
            onDrop={(e) => {
              if (!onDropEmail) return
              e.preventDefault()
              setDropTarget(null)
              const raw =
                e.dataTransfer.getData('application/x-nexmail-email') ||
                e.dataTransfer.getData('text/plain')
              const ids = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))]
              if (ids.length > 0) onDropEmail(ids, mb.id)
            }}
            className={cn(
              // 活动条始终占位（inactive 用透明边），切换文件夹时只有颜色换档，不会有位移
              'flex min-h-11 w-full items-center gap-2 rounded-lg border-s-2 px-3 py-2 text-start text-sm',
              'transition-colors motion-reduce:transition-none motion-reduce:animate-none',
              active
                ? 'border-primary bg-primary/10 font-medium text-primary'
                : 'border-transparent text-foreground hover:bg-muted',
              // 上游真的回 parentId（实测），层级就照它缩；没有 parentId 的行不动
              mb.parentId ? 'ms-4' : '',
              dropTarget === mb.id ? 'ring-2 ring-primary/60 ring-inset' : '',
            )}
          >
            {roleKey === 'mail.role.inbox' ? (
              <Inbox className={cn('h-4 w-4 shrink-0', !active && 'text-muted-foreground')} aria-hidden="true" />
            ) : (
              <Folder className={cn('h-4 w-4 shrink-0', !active && 'text-muted-foreground')} aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate">{roleKey ? t(roleKey) : mb.name}</span>
            {unread > 0 ? (
              <span
                className={cn(
                  'num shrink-0 rounded-full px-1.5 py-0.5 text-[11px] transition-colors motion-reduce:transition-none',
                  active ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
                )}
              >
                {unread}
              </span>
            ) : null}
          </button>
        )
      })}
      {accountId ? <MailboxManager accountId={accountId} mailboxes={mailboxes} onChanged={onChanged} /> : null}
    </nav>
  )
}

export default function MailPage() {
  const { t, i18n } = useTranslation()
  const isMobile = useIsMobile()
  const qc = useQueryClient()
  const confirm = useConfirm()

  const accounts = useMailAccounts()
  const [pickedAccountId, setPickedAccountId] = useState<string | null>(() => storedAccountId())
  // 只能用「已开通」的那一行：列表第一行可能是没凭据的壳，拿它当账号会得到一个空白邮箱。
  const account = useMemo(() => chooseMailAccount(accounts.data, pickedAccountId), [accounts.data, pickedAccountId])
  const usableAccounts = useMemo(
    () => (accounts.data ?? []).filter((a) => a.provisioned && a.stalwartAccountId.trim() !== ''),
    [accounts.data],
  )
  const session = useJmapSession(account?.stalwartAccountId, !!account)
  const accountId = useMemo(
    () => accountIdFromSession(session.data, account?.stalwartAccountId),
    [session.data, account],
  )

  // 切账号后所有「属于某个邮箱」的界面状态必须归零；否则会拿旧 mailboxId/page 去查新账号。
  const activeStalwartId = account?.stalwartAccountId ?? null
  useEffect(() => {
    if (!activeStalwartId) return
    setMailboxId(null)
    setPage(1)
    setSelected([])
    setOpenEmailId(null)
    setDraftFilters(EMPTY_FILTERS)
    setFilters(EMPTY_FILTERS)
    setComposerOpen(false)
    setComposerMinimized(false)
    setScheduledOpen(false)
    setSnoozeOpen(false)
    setSnoozeListOpen(false)
  }, [activeStalwartId])
  // 休假回复是 JMAP 的**可选**能力：上游没在 session 里 advertise 就不要给出入口，
  // 否则点开只会拿到一条 "Unknown capability"，等于在界面上承诺了一个不存在的功能。
  const oooSupported = useMemo(() => sessionHasCapability(session.data, CAP_VACATION), [session.data])

  const [mailboxId, setMailboxId] = useState<Id | null>(null)
  const [page, setPage] = useState(1)
  const [draftFilters, setDraftFilters] = useState<Filters>(EMPTY_FILTERS)
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [selected, setSelected] = useState<string[]>([])
  const [openEmailId, setOpenEmailId] = useState<Id | null>(null)
  const [composerOpen, setComposerOpen] = useState(false)
  const [composerMinimized, setComposerMinimized] = useState(false)
  const [composerSeed, setComposerSeed] = useState<ComposerSeed>({})
  const [oooOpen, setOooOpen] = useState(false)
  const [scheduledOpen, setScheduledOpen] = useState(false)
  const [snoozeOpen, setSnoozeOpen] = useState(false)
  const [snoozeListOpen, setSnoozeListOpen] = useState(false)
  const [snoozeItems, setSnoozeItems] = useState<SnoozeItem[]>([])
  const listRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const contextMenuRef = useRef<HTMLDivElement | null>(null)
  /** Shift 连选的锚点：上一次普通点击/连选落到的邮件 id */
  const selectionAnchorRef = useRef<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; ids: string[]; primaryId: string } | null>(null)
  const stateRef = useRef<{ email: string | null; mailbox: string | null }>({ email: null, mailbox: null })
  // 轮询掉线只报一次：每 45s 弹一条会把用户淹掉，且不告警就等于「界面不刷新」没人知道原因
  const pollDownRef = useRef(false)
  // 上一次轮询归属的账号：只有真的换账号才重置状态位（语言切换重启 effect 不该触发全量重取）
  const polledAccountRef = useRef<Id | null>(null)

  const mailboxesQ = useQuery({
    queryKey: ['mail', 'mailboxes', accountId],
    enabled: !!accountId,
    queryFn: () => getMailboxes(accountId!),
    staleTime: 60_000,
  })
  const mailboxes = useMemo(() => mailboxesQ.data ?? [], [mailboxesQ.data])

  useEffect(() => {
    if (mailboxId || mailboxes.length === 0) return
    const inbox = mailboxes.find((mb) => (mb.role ?? '').toLowerCase() === 'inbox') ?? mailboxes[0]
    setMailboxId(inbox.id)
  }, [mailboxes, mailboxId])

  // 文件夹集合变了：邮箱列表与邮件列表都要重取（删掉的邮箱里可能正是当前视图）
  const onFoldersChanged = useCallback((deletedIds?: Id[]) => {
    // 删除成功时必须把「当前正看着的那个夹」一起挑走，否则列表会继续去查一个已经不存在的
    // mailboxId，界面变成"这儿什么都没有"。给 null 让上面选收件箱的 effect 重挑。
    if (deletedIds && deletedIds.length > 0 && mailboxId && deletedIds.includes(mailboxId)) {
      setOpenEmailId(null)
      setMailboxId(null)
    }
    void qc.invalidateQueries({ queryKey: ['mail', 'mailboxes', accountId] })
    void qc.invalidateQueries({ queryKey: ['mail', 'list', accountId] })
  }, [qc, accountId, mailboxId, setOpenEmailId, setMailboxId])

  // 外部删掉了当前正在看的文件夹：列表再拿这个 id 去查只会永远空着。
  // 等邮箱列表落定后再判，避免首帧（列表还是空）就把用户挑的夹清掉。
  useEffect(() => {
    if (!mailboxId || mailboxesQ.isLoading || mailboxes.length === 0) return
    if (!mailboxes.some((mb) => mb.id === mailboxId)) {
      setMailboxId(null)
      setSelected([])
      setOpenEmailId(null)
      setPage(1)
    }
  }, [mailboxId, mailboxes, mailboxesQ.isLoading, setMailboxId, setOpenEmailId])

  const byId = useMemo(() => new Map(mailboxes.map((mb) => [mb.id, mb])), [mailboxes])
  const roleOf = useCallback(
    (role: string) => mailboxes.find((mb) => (mb.role ?? '').toLowerCase() === role) ?? null,
    [mailboxes],
  )
  const draftsMailbox = roleOf('drafts')
  const trashMailbox = roleOf('trash')
  const archiveMailbox = roleOf('archive')
  const sentMailbox = roleOf('sent')

  const filterCondition = useMemo(() => {
    if (!mailboxId) return null
    const cond: Record<string, unknown> = { inMailbox: mailboxId }
    // 条件名必须是服务器认的那些：实测 `unseen` / `attached` / `isUnread` / `keywords` / `NOT`
    // 一律 `unsupportedFilter`，而且它是**方法层错误**——整条 query 直接没结果，
    // 界面表现是「勾了只看未读就什么都没有」，看不出是筛选条件写错了。
    if (filters.unreadOnly) cond.notKeyword = KW_SEEN
    if (filters.hasAttachment) cond.hasAttachment = true
    if (filters.from.trim()) cond.from = filters.from.trim()
    if (filters.after) cond.after = filters.after
    if (filters.before) cond.before = filters.before
    const kw = filters.keyword.trim()
    if (kw) cond.text = kw
    return cond
  }, [mailboxId, filters])

  // 「连同子文件夹一起看」：inMailbox 只认单值，所以这个视图 = 每个邮箱一条查询再合并。
  // 范围有上限（subtreeScopeIds 的 capped），超了就不给这个视图，绝不悄悄只合并前几个。
  const [includeSub, setIncludeSub] = useState(false)
  const scope = useMemo(
    () => (mailboxId ? subtreeScopeIds(mailboxes, mailboxId) : { ids: [] as Id[], capped: false }),
    [mailboxes, mailboxId],
  )
  const hasChildren = scope.ids.length > 1 && !scope.capped
  const subEnabled = includeSub && hasChildren
  // 同一批筛选条件去掉 inMailbox，逐个邮箱发查询时再补上
  const baseCondition = useMemo(() => {
    if (!filterCondition) return null
    const rest: Record<string, unknown> = { ...filterCondition }
    delete rest.inMailbox
    return rest
  }, [filterCondition])
  useEffect(() => {
    // 换文件夹/换账号时，子树开关与"索引可疑"结论都要重置：
    // 探针是按 (账号, 文件夹) 判的，一个夹的瞬时失败不该污染其它夹。
    setIncludeSub(false)
    setSearchSuspect(false)
  }, [mailboxId, accountId])

  // 搜索索引的活体探针：本机实测过"对确实匹配的值返回空且不报错"的服务器。
  // 结果为空时，拿当前文件夹里真实存在的一封邮件、用它的主题词再问一次；搜不到就说明
  // 索引不可用——这时必须说出来，不能让界面把服务器故障显示成"没有匹配"。
  // 每个 (账号, 文件夹) 只探一次；探针本身失败不打扰用户（它只是诊断）。
  const [searchSuspect, setSearchSuspect] = useState(false)
  const probedRef = useRef(new Set<string>())

  const queryQ = useQuery({
    queryKey: ['mail', 'query', accountId, mailboxId, filters, page],
    enabled: !!accountId && !!filterCondition,
    queryFn: () =>
      queryEmails(accountId!, filterCondition!, {
        position: (page - 1) * PAGE_SIZE,
        limit: PAGE_SIZE,
      }),
  })

  /**
   * 列表行数据：摘要只要 `preview`（实测正常模式的服务器在默认属性集里就回它，见 keywords.ts）。
   * 这里显式 `fetchBodyValues: false`：列表不需要正文，而 Stalwart 本来也不给值
   * （`bodyValues` 恒空），带上去只是白付请求体积。
   */
  const listQ = useQuery({
    queryKey: ['mail', 'list', accountId, queryQ.data?.ids, mailboxId],
    enabled: !!accountId && !!queryQ.data && queryQ.data.ids.length > 0,
    queryFn: () =>
      getEmails(accountId!, queryQ.data!.ids, {
        properties: EMAIL_LIST_PROPERTIES,
        fetchBodyValues: false,
      }),
  })

  /**
   * 子树视图的数据：每个邮箱各查一页（limit 覆盖到当前页需要的条数），合并去重后按时间排序再切页。
   * 排序用客户端做——上游没有"跨多个邮箱按时间"的查询；total 是各邮箱 total 之和
   * （未读筛选等条件已带上），同一封邮件同时在多个邮箱里时会略偏大，界面上不承诺绝对精确。
   */
  const subtreeQ = useQuery({
    queryKey: ['mail', 'subtree', accountId, mailboxId, scope.ids, baseCondition, page],
    enabled: !!accountId && subEnabled,
    queryFn: async () => {
      // 每个邮箱各查一页；collapseThreads 用默认（true），返回的是**每线程一条代表信**，
      // 分页单位因此与普通列表一致，不会出现"取 20 条却只渲染 6 行"。
      const per = await Promise.all(
        scope.ids.map((id) =>
          queryEmails(accountId!, { ...(baseCondition ?? {}), inMailbox: id }, { position: 0, limit: page * PAGE_SIZE }),
        ),
      )
      const ids = [...new Set(per.flatMap((r) => r.ids))]
      const total = per.reduce((n, r) => n + r.total, 0)
      const timeOf = (e: Email) => {
        const t = Date.parse(e.receivedAt ?? e.sentAt ?? '')
        return Number.isNaN(t) ? 0 : t
      }
      // 分批取：session 的 maxObjectsInGet（Stalwart 默认 500、mock 256）是硬上限，
      // 子夹一多，一次取全部 id 会整批被拒。
      const list: Email[] = []
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200)
        list.push(...(await getEmails(accountId!, chunk, { properties: EMAIL_LIST_PROPERTIES, fetchBodyValues: false })))
      }
      // 同一线程可能在多个子夹里各有一条代表信：按 threadId 去重，留最新的那封
      const byThread = new Map<string, Email>()
      for (const e of list) {
        const key = e.threadId ?? e.id
        const prev = byThread.get(key)
        if (!prev || timeOf(e) > timeOf(prev)) byThread.set(key, e)
      }
      const merged = [...byThread.values()].sort((a, b) => timeOf(b) - timeOf(a))
      return { emails: merged.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total }
    },
  })

  const emails = useMemo(
    () => (subEnabled ? (subtreeQ.data?.emails ?? []) : (listQ.data ?? [])),
    [subEnabled, subtreeQ.data, listQ.data],
  )

  // 线程树：Thread/get 只给扁平 id，父子关系在这里按 references/inReplyTo 自己建
  const threadIds = useMemo(
    () => [...new Set(emails.map((e) => e.threadId).filter((x): x is string => !!x))],
    [emails],
  )
  const threadsQ = useQuery({
    queryKey: ['mail', 'threads', accountId, threadIds],
    enabled: !!accountId && threadIds.length > 0,
    queryFn: () => getThreads(accountId!, threadIds),
    staleTime: 30_000,
  })

  const rows: ThreadRow[] = useMemo(() => {
    const trees = buildThreadTrees(emails as ThreadEmailInput[])
    const out = threadRows(trees)
    // 同一线程可能只有一封进了当前页：其余 id 从 Thread/get 补齐，保证计数正确
    const byThread: Record<string, string[]> = {}
    for (const th of threadsQ.data ?? []) byThread[th.id] = th.emailIds
    return out.map((r) => {
      const all = byThread[r.threadId]
      if (!all || all.length <= r.allEmailIds.length) return r
      const missing = all.filter((id) => !r.allEmailIds.includes(id))
      return {
        ...r,
        allEmailIds: [...r.allEmailIds, ...missing],
        collapsedEmailIds: [...r.collapsedEmailIds, ...missing],
        collapsedCount: r.collapsedCount + missing.length,
        hasChildren: true,
      }
    })
  }, [emails, threadsQ.data])

  const emailById = useMemo(() => new Map(emails.map((e) => [e.id, e])), [emails])
  const openEmail = openEmailId ? emailById.get(openEmailId) ?? null : null

  useEffect(() => {
    if (!accountId || !mailboxId) return
    const kw = filters.keyword.trim()
    if (!kw || searchSuspect || !queryQ.isSuccess) return
    if ((queryQ.data?.ids.length ?? 0) > 0) return // 有结果就不用证明什么
    const key = `${accountId}:${mailboxId}`
    if (probedRef.current.has(key)) return
    probedRef.current.add(key)
    let alive = true
    void (async () => {
      try {
        const any = await queryEmails(accountId, { inMailbox: mailboxId }, { position: 0, limit: 1 }, { collapseThreads: false })
        const id = any.ids[0]
        if (!id) return // 文件夹本身是空的：证明不了索引好坏
        const [probe] = await getEmails(accountId, [id], { properties: ['id', 'subject'], fetchBodyValues: false })
        const token = probeTokenFrom(probe?.subject)
        if (!token) return
        const hit = await queryEmails(accountId, { inMailbox: mailboxId, text: token }, { position: 0, limit: 1 }, { collapseThreads: false })
        if (!alive) return
        if (searchIndexVerdict({ folderHasMail: true, token, hits: hit.ids.length }) === 'broken') setSearchSuspect(true)
      } catch {
        // 诊断失败就当作没有结论，不做任何提示
      }
    })()
    return () => {
      alive = false
    }
  }, [accountId, mailboxId, filters.keyword, queryQ.isSuccess, queryQ.data, searchSuspect])

  const readQ = useQuery({
    queryKey: ['mail', 'email', accountId, openEmailId],
    enabled: !!accountId && !!openEmailId,
    queryFn: () => getEmails(accountId!, [openEmailId!]),
    staleTime: 30_000,
  })
  const detail = readQ.data?.[0] ?? openEmail

  // 发件身份：EmailSubmission/set 必须带 identityId
  const identitiesQ = useQuery({
    queryKey: ['mail', 'identities', accountId],
    enabled: !!accountId,
    queryFn: () => getIdentities(accountId!),
    staleTime: 5 * 60_000,
  })
  const identities = useMemo(() => identitiesQ.data ?? [], [identitiesQ.data])
  const [pickedIdentityId, setPickedIdentityId] = useState<string | null>(null)
  // 用户选过就用他选的，没选（或换了账号导致 id 失效）就退回第一个：
  // 不做「effect 里 setState 同步 query 结果」那种容易来回抖的写法。
  const chosenIdentityId = identities.some((i) => i.id === pickedIdentityId)
    ? pickedIdentityId
    : identities[0]?.id ?? null
  const chosenIdentity = identities.find((i) => i.id === chosenIdentityId) ?? null
  const identityId = chosenIdentityId
  // 本账号 + 各别名的域用来判断外部发件人；别名的域也算内部，避免把自家别名标成外部。
  const ownAddresses = useMemo(
    () => [account?.email ?? '', ...identities.map((i) => i.email)].filter((a): a is string => !!a),
    [account, identities],
  )

  const openRow = useMemo(() => (openEmailId ? rows.find((r) => r.allEmailIds.includes(openEmailId)) ?? null : null), [rows, openEmailId])

  // 折叠的旧邮件可能不在当前页的列表里：点开时按线程整取（单层折叠）
  const [threadCache, setThreadCache] = useState<Record<Id, Email>>({})
  const collapsedForReader = useMemo(() => {
    if (!openRow) return []
    return openRow.collapsedEmailIds
      .map((id) => threadCache[id] ?? emailById.get(id))
      .filter((e): e is Email => !!e && e.id !== openEmailId)
  }, [openRow, emailById, threadCache, openEmailId])

  const expandThread = useCallback(async () => {
    if (!accountId || !openRow) return
    const missing = openRow.allEmailIds.filter((id) => !emailById.has(id) && !threadCache[id])
    if (missing.length === 0) return
    try {
      // 补行只要「这封存在、它的归属与时间」，不显示摘要列（列表列只读 emailById，
      // 也就是 listQ 那一批），所以这里保持不取正文：`fetchBodyValues:false` 之后
      // 服务器只回部件不回值（实测 Stalwart 连 `fetchBodyValues:true` 也回空 map），
      // 摘要走 `EMAIL_LIST_PROPERTIES` 里的 `preview`，正文留给读者侧那条下载路。
      const got = await getEmails(accountId, missing, { properties: EMAIL_LIST_PROPERTIES, fetchBodyValues: false })
      setThreadCache((cache) => {
        const next = { ...cache }
        for (const e of got) next[e.id] = e
        return next
      })
    } catch {
      toast.error(t('mail.toast.actionFailed'))
    }
  }, [accountId, openRow, emailById, threadCache, t])

  const refresh = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: ['mail'] })
  }, [qc])

  // 轮询增量：一期没有推送，靠 Email/changes + Mailbox/changes
  useEffect(() => {
    if (!accountId) return
    // 换账号必须把 state 退回 null：JMAP 的 state 位是**按账号**的，
    // 拿上一个账号的 email/mailbox state 去打新账号，第一轮就会回
    // stateMismatch / olderStateNotAvailable，而且每 45s 重复同一个必败请求。
    // 放在这里而不是另起一个 effect，是为了让「清 state」和「起轮询」同一时刻发生。
    if (polledAccountRef.current !== accountId) {
      const first = polledAccountRef.current === null
      polledAccountRef.current = accountId
      stateRef.current = { email: null, mailbox: null }
      pollDownRef.current = false
      if (!first) {
        // 换账号：视图状态全是上一个账号的（mailboxId 甚至可能是别人的），必须一起清。
        // 清成 null 后，选收件箱的那个 effect 会自动给新账号挑一个默认夹。
        setMailboxId(null)
        setSelected([])
        setOpenEmailId(null)
        setPage(1)
        setSearchSuspect(false)
        probedRef.current.clear()
      }
    }
    let alive = true
    const tick = async () => {
      try {
        // state 为 null 的第一帧是「拿基线」：实测上游此时把**每个已有 id 都列进 created**，
        // 若照此判定 changed 就会在刚加载完再全量刷一次。基线只负责记下 newState。
        const baseline = stateRef.current.email === null || stateRef.current.mailbox === null
        const [e, m] = await Promise.all([
          emailChanges(accountId, stateRef.current.email),
          mailboxChanges(accountId, stateRef.current.mailbox),
        ])
        if (!alive) return
        stateRef.current = { email: e.newState ?? stateRef.current.email, mailbox: m.newState ?? stateRef.current.mailbox }
        if (baseline) return
        // 掉线后恢复：期间可能漏掉了变更，补一次全量刷新，并把「已恢复」告诉用户
        if (pollDownRef.current) {
          pollDownRef.current = false
          toast.success(t('mail.poll.recovered'))
          await refresh()
          return
        }
        if (changesFound(e)) await refresh()
        // 邮件没变、但文件夹变了（别的标签页/后台建了或删了文件夹）：只刷侧栏，不动列表
        if (changesFound(m)) void qc.invalidateQueries({ queryKey: ['mail', 'mailboxes', accountId] })
      } catch {
        if (!alive) return
        // 失败必须把 state 退回 null，让下一轮做全量：留着旧 state 就是每 45s 撞同一堵墙，
        // 界面从此不再刷新。同时把列表标脏，别让用户对着陈旧数据。
        stateRef.current = { email: null, mailbox: null }
        if (pollDownRef.current) return
        pollDownRef.current = true
        void qc.invalidateQueries({ queryKey: ['mail', 'mailboxes', accountId] })
        void qc.invalidateQueries({ queryKey: ['mail', 'query', accountId] })
        void qc.invalidateQueries({ queryKey: ['mail', 'list', accountId] })
        toast.error(t('mail.poll.gap'))
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), POLL_INTERVAL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [accountId, refresh, qc, t])

  /**
   * 标已读 / 标星。**刻意不做乐观更新**：JMAP 的方法 ok 不等于对象写成功，
   * 乐观翻转后再被服务端拒绝就会得到「界面上已读、刷新后又变未读」的假象。
   * 这里照原样刷新列表，成功保持静默，只在真没写进去时给一条可见的失败提示——
   * 否则用户的观感就是「点了没反应」。
   *
   * 第二件必须做的事：发**完整的**关键字表。实测 Stalwart 对 `Email/set.update.keywords`
   * 是整体替换，只发改动的那一个键会把这封信其余关键字（标星、已回复）一起抹掉。
   * 所以每封邮件的当前关键字要先拿到；拿不到就不发（宁可可重试地报一次失败，
   * 也不发一张没底数的表过去把数据洗掉）。
   */
  /**
   * 侧栏未读角标的乐观增量：服务端要等下一轮轮询才回新数字，先本地加减让角标跟手。
   * 失败路径不手工回滚，直接 invalidate 邮箱列表拿服务端真值——回滚账目容易和"部分成功"打架。
   */
  const bumpUnread = (deltas: Record<string, number>) => {
    if (!accountId || Object.keys(deltas).length === 0) return
    qc.setQueryData<Mailbox[]>(['mail', 'mailboxes', accountId], (old) => {
      if (!old) return old
      return old.map((mb) => {
        const d = deltas[mb.id]
        if (!d) return mb
        return { ...mb, unreadEmails: Math.max(0, (mb.unreadEmails ?? 0) + d) }
      })
    })
  }

  const patchKeywords = async (ids: string[], patch: KeywordsPatch) => {
    if (!accountId || ids.length === 0) return
    const known = new Map<string, Record<string, boolean>>()
    for (const id of ids) {
      const e = emailById.get(id) ?? threadCache[id]
      if (e?.keywords) known.set(id, e.keywords)
    }
    const missing = ids.filter((id) => !known.has(id))
    if (missing.length > 0) {
      try {
        // 只补关键字底数：属性集合里没有正文，`fetchBodyValues:false` 再明确一次「别回正文」，
        // 这一处跟摘要无关，不许顺手把这页的正文都拖回来。
        const got = await getEmails(accountId, missing, { properties: ['id', 'keywords'], fetchBodyValues: false })
        for (const e of got) known.set(e.id, e.keywords ?? {})
      } catch {
        // 底数取不到就当这几封没有证据，下面统一按失败交代，不静默
      }
    }
    const byId: Record<string, Record<string, boolean>> = {}
    const noBaseline: string[] = []
    for (const id of ids) {
      const kw = known.get(id)
      if (!kw) {
        noBaseline.push(id)
        continue
      }
      byId[id] = applyKeywords(kw, patch)
    }
    const targets = Object.keys(byId)
    if (targets.length === 0) {
      toast.error(t('mail.toast.markFailed', { total: ids.length }))
      return
    }
    // 乐观更新角标：**只有这次 patch 真的动了读/未读**才算，而且只对"状态真的翻转"的邮件计数。
    // 标星（\Flagged）之类的 patch 不含 \Seen，照着 nowSeen=false 去算会把已读邮件当成未读、角标反而 +1。
    const touchesSeen =
      Object.prototype.hasOwnProperty.call(patch, '\\Seen') || Object.prototype.hasOwnProperty.call(patch, '$seen')
    if (touchesSeen) {
      const deltaRows = targets.map((id) => {
        const e = emailById.get(id) ?? threadCache[id]
        return { id, mailboxIds: e?.mailboxIds, keywords: known.get(id) }
      })
      bumpUnread(unreadDeltaByMailbox(deltaRows, targets, patch['\\Seen'] === true))
    }
    let res: SetResponseLike
    try {
      res = await setEmailKeywords(accountId, byId)
    } catch {
      // 整个请求都没回来（网络 / problem）：同样要说出来，别静默
      await qc.invalidateQueries({ queryKey: ['mail', 'mailboxes', accountId] })
      await refresh()
      toast.error(t('mail.toast.markFailed', { total: ids.length }))
      return
    }
    await refresh()
    const failed = [...noBaseline, ...failedUpdateIds(res, targets)]
    if (failed.length > 0) {
      // 有失败就拿服务端真值把角标对齐（乐观值可能已经高了或低了）
      void qc.invalidateQueries({ queryKey: ['mail', 'mailboxes', accountId] })
    }
    if (failed.length === 0) return
    toast.error(
      failed.length >= ids.length
        ? t('mail.toast.markFailed', { total: ids.length })
        : t('mail.toast.markPartial', { total: ids.length, failed: failed.length }),
    )
  }

  /**
   * 撤销移动：按移动前抓到的 mailboxIds 原样写回。
   * 只对「所有邮件都拿到了原始归属」的批次提供撤销——少一封就不发这张可能把位置写错的票。
   */
  const undoMove = async (originals: Record<string, Record<Id, boolean>>) => {
    if (!accountId) return
    const ids = Object.keys(originals)
    if (ids.length === 0) return
    let res: SetResponseLike
    try {
      res = await setEmailMailboxes(accountId, originals)
    } catch {
      await refresh()
      toast.error(t('mail.toast.undoFailed', { total: ids.length }))
      return
    }
    await refresh()
    const failed = failedUpdateIds(res, ids)
    if (failed.length === 0) toast.success(t('mail.toast.undone'))
    else if (failed.length === ids.length) toast.error(t('mail.toast.undoFailed', { total: ids.length }))
    else toast.error(t('mail.toast.undoPartial', { total: ids.length, failed: failed.length }))
  }

  const moveTo = async (ids: string[], target: Id | null) => {
    if (!accountId || !target || ids.length === 0) return
    // 先把原归属留住：移动成功后 refresh 会用服务器的新位置覆盖 emailById。
    const originals: Record<string, Record<Id, boolean>> = {}
    for (const id of ids) {
      const e = emailById.get(id) ?? threadCache[id]
      if (e?.mailboxIds && Object.keys(e.mailboxIds).length > 0) originals[id] = { ...e.mailboxIds }
    }
    let res: SetResponseLike
    try {
      res = await moveEmails(accountId, ids, target)
    } catch {
      await refresh()
      toast.error(t('mail.toast.moveFailed', { total: ids.length }))
      return
    }
    // 先刷新再报结果：界面显示的必须是服务器上的真实位置，不是「我们希望它移动了」
    await refresh()
    // 移走的邮件已经不在当前文件夹：选中集合与阅读器都别继续指着它们
    setSelected((prev) => prev.filter((id) => !ids.includes(id)))
    if (openEmailId && ids.includes(openEmailId)) setOpenEmailId(null)
    // 移动是 Email/set.update：与改关键字用同一条判据（逐 id 看 updated 里有没有证据）
    const failed = failedUpdateIds(res, ids)
    if (failed.length === 0) {
      const onlyTarget = (map: Record<Id, boolean>) => Object.keys(map).length === 1 && map[target] === true
      const undoable =
        Object.keys(originals).length === ids.length && ids.some((id) => !onlyTarget(originals[id]))
      if (undoable) {
        toast.success(t('mail.toast.moved'), {
          action: { label: t('mail.toast.undo'), onClick: () => void undoMove(originals) },
        })
      } else {
        toast.success(t('mail.toast.moved'))
      }
    } else if (failed.length === ids.length) toast.error(t('mail.toast.moveFailed', { total: ids.length }))
    else toast.error(t('mail.toast.movePartial', { total: ids.length, failed: failed.length }))
  }

  const destroy = async (ids: string[]) => {
    if (!accountId || ids.length === 0) return
    if (!(await confirm({ destructive: true, title: t('mail.action.delete'), description: t('mail.confirm.delete') }))) return
    let res: SetResponseLike
    try {
      res = await destroyEmails(accountId, ids)
    } catch {
      await refresh()
      toast.error(t('mail.toast.destroyFailed', { total: ids.length }))
      return
    }
    setSelected([])
    if (openEmailId && ids.includes(openEmailId)) setOpenEmailId(null)
    await refresh()
    // destroyed / notDestroyed 才是删除的真实结果：await 没抛错不代表删掉了
    //（不在 trash 里、没权限、ifInState 冲突都会整批躺在 notDestroyed 里）。
    // 既没进 destroyed 也没进 notDestroyed 的那些同样算没删掉——没有任何写入证据。
    const done = new Set((res.destroyed ?? []).map((id) => String(id)))
    const failed = ids.filter((id) => !done.has(id))
    if (failed.length === 0) toast.success(t('mail.toast.deleted'))
    else if (failed.length === ids.length) toast.error(t('mail.toast.destroyFailed', { total: ids.length }))
    else toast.error(t('mail.toast.destroyPartial', { total: ids.length, failed: failed.length }))
  }

  const openThread = async (row: ThreadRow) => {
    const id = row.primaryEmailId
    setOpenEmailId(id)
    if (!accountId) return
    const hit = emailById.get(id)
    // 原来这里是 `.then(refresh).catch(() => undefined)`：真抛错也被吞成静默，
    // 用户看到的就是「读过之后它还是未读」却没有任何解释。改走同一条报失败的路。
    if (hit && isUnread(hit)) void patchKeywords([id], seenPatch(true))
  }

  const startCompose = (seed: ComposerSeed) => {
    // 单撰写框：已有最小化草稿时先展开它，别用新 seed 把未发送内容重置成孤儿草稿。
    if (composerOpen && composerMinimized) {
      setComposerMinimized(false)
      toast.info(t('mail.compose.minimizedExisting'))
      return
    }
    setComposerMinimized(false)
    setComposerSeed(seed)
    setComposerOpen(true)
  }

  /**
   * 引用块要先拿到正文再开撰写框。
   *
   * 正文是异步的（实测只能按部件 blobId 下载，见 ReaderView 的 useEmailBody），
   * 原来这里同步读 `bodyValues` —— 在真机上永远是空，于是每封回复都是「没有引用的回复」，
   * 用户看不出来，收信人更看不出来。取不到就照常打开撰写框（头部信息还是要有），
   * 但绝不拿主题或收件人冒充被引用的正文。
   */
  const reply = async (email: Email, all: boolean) => {
    if (!accountId) return
    const body = await fetchEmailBody(accountId, email).catch(() => ({ html: '', text: '' }))
    const sender = email.from?.[0] ?? null
    const to: Array<{ name?: string | null; email?: string | null }> = all
      ? [...(email.from ?? []), ...(email.to ?? []), ...(email.cc ?? [])].filter((a) => a.email && a.email !== sender?.email)
      : sender
        ? [sender]
        : []
    startCompose({
      to: to.map((a) => ({ name: a.name ?? undefined, email: a.email ?? '' })),
      subject: (email.subject ?? '').startsWith('Re:') ? email.subject ?? '' : `Re: ${email.subject ?? ''}`,
      replyTo: {
        messageId: email.messageId,
        references: email.references,
        threadId: email.threadId ?? null,
        subject: email.subject,
        sender,
        receivedAt: email.receivedAt,
        html: body.html || undefined,
        text: body.text || undefined,
      },
      keywords: { '\\Answered': true },
    })
  }

  const forward = async (email: Email) => {
    if (!accountId) return
    const body = await fetchEmailBody(accountId, email).catch(() => ({ html: '', text: '' }))
    startCompose({
      subject: (email.subject ?? '').startsWith('Fwd:') ? email.subject ?? '' : `Fwd: ${email.subject ?? ''}`,
      replyTo: {
        threadId: email.threadId ?? null,
        subject: email.subject,
        sender: email.from?.[0] ?? null,
        receivedAt: email.receivedAt,
        html: body.html || undefined,
        text: body.text || undefined,
      },
      keywords: { '\\Forwarded': true },
    })
  }

  // 键盘监听只注册一次，动作函数通过 ref 取最新版：patchKeywords/reply 每次都重建，直接进依赖会反复解绑重绑。
  const keyActionsRef = useRef({ patchKeywords, reply })
  keyActionsRef.current = { patchKeywords, reply }

  /**
   * 列表键盘游标：j/k 在行之间移动焦点，x 选中，u 已读/未读，s 星标，r 回复，/ 搜关键词，Esc 退出。
   * 输入态与任何打开的对话框里不接管按键；Enter 由 DataTable 的行自己处理，避免和行内按钮抢。
   */
  useEffect(() => {
    if (isMobile) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null
      const editable = !!target?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
      const action = mailKeyAction({ key: e.key, editable, modified: e.ctrlKey || e.metaKey || e.altKey })
      if (!action) return
      if (contextMenu) {
        if (action === 'close') setContextMenu(null)
        return
      }
      if (composerOpen || oooOpen) return
      // 只要有任何打开的对话框就不要接管按键；不依赖 data-state，避免 Radix 的时序差异
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return

      // DataTable 在宽屏也可能走紧凑卡片（左栏窄于 640px）：可聚焦行是 role=button 的 div，不是 tr。
      const rowSelector = '[role="button"][tabindex="0"], tr[tabindex="0"]'
      const rowEls = Array.from(listRef.current?.querySelectorAll<HTMLElement>(rowSelector) ?? [])
      const currentRow = (target?.closest(rowSelector) as HTMLElement | null) ?? null
      const currentId = currentRow?.querySelector('[data-mail-id]')?.getAttribute('data-mail-id') ?? null
      const activeId = currentId ?? openEmailId ?? null
      const activeEmail = activeId
        ? emailById.get(activeId) ?? threadCache[activeId] ?? (detail?.id === activeId ? detail : undefined)
        : undefined
      const focusRow = (index: number) => {
        if (rowEls.length === 0) return
        const row = rowEls[Math.max(0, Math.min(rowEls.length - 1, index))]
        row.focus({ preventScroll: true })
        row.scrollIntoView({ block: 'nearest' })
      }
      const currentIndex = currentRow ? rowEls.indexOf(currentRow) : -1

      switch (action) {
        case 'next':
          e.preventDefault()
          focusRow(currentIndex < 0 ? 0 : currentIndex + 1)
          break
        case 'prev':
          e.preventDefault()
          focusRow(currentIndex < 0 ? rowEls.length - 1 : currentIndex - 1)
          break
        case 'toggleSelect':
          if (!activeId) return
          e.preventDefault()
          setSelected((prev) => (prev.includes(activeId) ? prev.filter((id) => id !== activeId) : [...prev, activeId]))
          break
        case 'toggleSeen':
          // 没有关键字底数就不猜方向：先让列表把这条取回来，别把已读/未读写反。
          if (!activeId || !activeEmail) return
          e.preventDefault()
          // 目标值是“这条现在是不是已读”：未读 → 标已读，已读 → 标未读。
          void keyActionsRef.current.patchKeywords([activeId], seenPatch(toggledSeen(!isUnread(activeEmail))))
          break
        case 'toggleFlag':
          if (!activeId || !activeEmail) return
          e.preventDefault()
          void keyActionsRef.current.patchKeywords([activeId], flaggedPatch(!isFlagged(activeEmail)))
          break
        case 'reply':
          if (!activeEmail) return
          e.preventDefault()
          void keyActionsRef.current.reply(activeEmail, false)
          break
        case 'search':
          e.preventDefault()
          searchRef.current?.focus()
          break
        case 'close':
          if (selected.length > 0) {
            e.preventDefault()
            setSelected([])
          } else if (openEmailId) {
            e.preventDefault()
            setOpenEmailId(null)
          }
          break
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [isMobile, composerOpen, oooOpen, openEmailId, selected, emailById, threadCache, detail, contextMenu])

  const visibleIds = useMemo(() => rows.map((r) => r.primaryEmailId), [rows])

  /**
   * Shift 连选：DataTable 只提供单行切换，框架区不能改；这里在列表容器的捕获阶段接管。
   * 可点区域不止正文——复选框、卡片主体都能当目标；点到行内操作按钮则让它自己处理。
   * 行 id 取最近的、包含 [data-mail-id] 的祖先，因此复选框与正文都能落到同一行。
   */
  const rowIdFromTarget = useCallback((target: HTMLElement | null): string | null => {
    let el: HTMLElement | null = target
    while (el && listRef.current?.contains(el)) {
      const id = el.querySelector('[data-mail-id]')?.getAttribute('data-mail-id')
      if (id) return id
      el = el.parentElement
    }
    return null
  }, [])

  const onListClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target instanceof HTMLElement ? e.target : null
    if (!target || !listRef.current?.contains(target)) return
    const rowId = rowIdFromTarget(target)
    if (!rowId) return
    if (!e.shiftKey) {
      selectionAnchorRef.current = rowId
      return
    }
    // 行内的星标、移动等按钮有自己的语义，Shift+点它们不当作连选。
    const checkbox = target.closest('[role="checkbox"], input[type="checkbox"]')
    if (!checkbox && target.closest('button, a, input, select, label')) return
    e.preventDefault()
    e.stopPropagation()
    const range = rangeSelection(visibleIds, selectionAnchorRef.current, rowId)
    setSelected((prev) => Array.from(new Set([...prev, ...range])))
    selectionAnchorRef.current = rowId
  }

  const onListContextMenuCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target instanceof HTMLElement ? e.target : null
    if (!target) return
    const rowId = rowIdFromTarget(target)
    if (!rowId) return
    e.preventDefault()
    e.stopPropagation()
    const ids = draggedSelection(selected, rowId)
    if (!selected.includes(rowId)) setSelected(ids)
    setContextMenu({ x: e.clientX, y: e.clientY, ids, primaryId: rowId })
  }

  // 换账号/文件夹/页/筛选后，上一屏的锚点就不该再参与本屏的区间计算。
  useEffect(() => {
    selectionAnchorRef.current = null
  }, [accountId, mailboxId, page, filters, includeSub])

  useEffect(() => {
    if (!contextMenu) return
    const closeOutside = (e: MouseEvent) => {
      if (contextMenuRef.current?.contains(e.target as Node)) return
      setContextMenu(null)
    }
    const closeKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null)
    }
    const closeViewport = () => setContextMenu(null)
    document.addEventListener('mousedown', closeOutside, true)
    document.addEventListener('keydown', closeKey, true)
    window.addEventListener('scroll', closeViewport, true)
    window.addEventListener('resize', closeViewport)
    return () => {
      document.removeEventListener('mousedown', closeOutside, true)
      document.removeEventListener('keydown', closeKey, true)
      window.removeEventListener('scroll', closeViewport, true)
      window.removeEventListener('resize', closeViewport)
    }
  }, [contextMenu])

  /** 阅读区快速回复：只走现有 JMAP 发送链路，不需要后端新增接口 */
  const quickReply = async (email: Email, text: string): Promise<boolean> => {
    if (!accountId) return false
    if (!identityId || !chosenIdentity) {
      toast.error(t('mail.compose.noIdentity'))
      return false
    }
    if (!draftsMailbox) {
      toast.error(t('mail.compose.noDraftsMailbox'))
      return false
    }
    const target = (email.replyTo?.[0]?.email ? email.replyTo[0] : email.from?.[0]) ?? null
    if (!target?.email) {
      toast.error(t('mail.compose.needRecipient'))
      return false
    }
    const payload = buildQuickReplyPayload({
      text,
      subject: email.subject,
      from: { email: chosenIdentity.email, name: chosenIdentity.name },
      to: [{ name: target.name ?? undefined, email: target.email }],
      messageId: email.messageId,
      references: email.references,
      threadId: email.threadId,
      draftsMailboxId: draftsMailbox.id,
      signature: chosenIdentity.textSignature,
    })
    try {
      const sent = await sendFromDraft(
        accountId,
        { createId: `quick-${Date.now().toString(36)}`, payload },
        identityId,
        sentMailbox?.id ?? null,
      )
      await refresh()
      toast.success(t('mail.compose.sent'))
      const rejected = deliverySummary(sent.delivery).rejected
      if (rejected.length > 0) {
        const first = rejected[0]
        const detail = first.reply || t('mail.compose.deliveryNoReason')
        toast.error(
          rejected.length > 1
            ? t('mail.compose.deliveryRejectedMany', { total: rejected.length, to: first.to, detail })
            : t('mail.compose.deliveryRejected', { to: first.to, detail }),
        )
      }
      return true
    } catch (e) {
      const reason = e instanceof Error ? e.message : ''
      toast.error(reason ? t('mail.compose.sendFailedReason', { reason: t(reasonKey(reason), { reason }) }) : t('mail.compose.sendFailed'))
      return false
    }
  }

  const keywordForHighlight = filters.keyword.trim()
  const highlighted = (text: string): React.ReactNode => {
    if (!keywordForHighlight) return text
    const parts = splitHighlight(text, keywordForHighlight)
    if (!hasHit(parts)) return text
    return parts.map((part, i) =>
      part.hit ? (
        <mark key={i} className="rounded bg-primary/20 px-0.5 text-foreground">
          {part.text}
        </mark>
      ) : (
        <span key={i}>{part.text}</span>
      ),
    )
  }

  const columns: Column<ThreadRow>[] = [
    {
      key: 'subject',
      title: t('mail.field.subject'),
      mobile: 'title',
      render: (r) => {
        const e = emailById.get(r.primaryEmailId)
        const unread = isUnread(e)
        const reading = r.primaryEmailId === openEmailId
        return (
          <span className="flex min-w-0 items-center gap-2">
            {r.hasChildren ? <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
            {isFlagged(e) ? <Star className="h-3.5 w-3.5 shrink-0 fill-current text-warning" aria-hidden="true" /> : null}
            {unread ? <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-info" /> : null}
            {/* 阅读中的那封：一条 border-primary 活动条 + 淡底，内边距固定，换档时只换颜色 */}
            <span
              data-mail-id={r.primaryEmailId}
              draggable
              title={t('mail.list.dragHint')}
              onDragStart={(e) => {
                const ids = draggedSelection(selected, r.primaryEmailId)
                if (!selected.includes(r.primaryEmailId)) setSelected(ids)
                e.dataTransfer.setData('application/x-nexmail-email', ids.join(','))
                e.dataTransfer.setData('text/plain', ids.join(','))
                e.dataTransfer.effectAllowed = 'move'
              }}
              className={cn(
                'min-w-0 cursor-grab truncate rounded-e-full py-0.5 ps-2 pe-2 transition-colors motion-reduce:transition-none active:cursor-grabbing',
                reading ? 'border-s-2 border-primary bg-primary/10 text-primary' : unread ? 'font-medium text-foreground' : 'text-muted-foreground',
              )}
            >
              {highlighted(e?.subject || t('mail.list.noSubject'))}
            </span>
            {r.collapsedCount > 0 ? (
              <span className="num shrink-0 rounded-full bg-muted px-1.5 text-[11px] text-muted-foreground">{r.collapsedCount + 1}</span>
            ) : null}
          </span>
        )
      },
    },
    {
      key: 'from',
      title: t('mail.field.from'),
      mobile: 'sub',
      render: (r) => {
        const e = emailById.get(r.primaryEmailId)
        return (
          <span
            className={cn(
              'truncate transition-colors motion-reduce:transition-none',
              r.primaryEmailId === openEmailId ? 'text-primary' : isUnread(e) ? 'font-medium text-foreground' : 'text-muted-foreground',
            )}
          >
            {displayNameOf(e?.from?.[0], t('mail.list.unknownSender'))}
          </span>
        )
      },
    },
    {
      key: 'snippet',
      title: t('mail.field.preview'),
      // 手机上也要有摘要：这条列表的数据源是服务器的 `preview`（实测正常模式的 Stalwart
      // 在默认属性集里就回它），而移动优先是本项目的要求——原来标 'hidden' 时，
      // MobileCard 把整列滤掉（`columns.filter(c => c.mobile !== 'hidden')`），
      // 手机上只剩主题/发件人/时间，今晚修的摘要通路在手机上等于看不见。
      mobile: 'sub',
      render: (r) => {
        const e = emailById.get(r.primaryEmailId)
        // 拿不到摘要就是**空**，不回落成收件人。
        // 老写法是 `e?.preview || addressesText(e?.to)`：一旦 preview 拿不到就印收件人列表，
        // 界面看着「有摘要」、内容其实来自另一个字段，是最难被发现的那类误导。
        // 留空格子比给假内容诚实（收件人在这里仍然有 from 那一列可看）。
        // 数据是纯文本（snippetFrom 只出纯文本），当普通字符串渲染，React 自带转义。
        const snippet = snippetFrom(e, LIST_SNIPPET_CHARS)
        if (!snippet) return null
        return (
          <span className={cn('line-clamp-1', r.primaryEmailId === openEmailId ? 'text-primary' : 'text-muted-foreground')}>{highlighted(snippet)}</span>
        )
      },
    },
    {
      key: 'size',
      title: t('mail.field.size'),
      mobile: 'hidden',
      render: (r) => <span className="num text-xs text-muted-foreground">{formatBytes(emailById.get(r.primaryEmailId)?.size)}</span>,
    },
    {
      key: 'receivedAt',
      title: t('mail.field.receivedAt'),
      mobile: 'sub',
      width: 110,
      render: (r) => <span className="num whitespace-nowrap">{formatReceivedAt(emailById.get(r.primaryEmailId)?.receivedAt, i18n.language)}</span>,
    },
  ]

  const chips: Array<{ key: string; label: string; on: boolean; toggle: () => void }> = [
    { key: 'unread', label: t('mail.filter.unread'), on: filters.unreadOnly, toggle: () => { setFilters((f) => ({ ...f, unreadOnly: !f.unreadOnly })); setPage(1) } },
    { key: 'attach', label: t('mail.filter.attachment'), on: filters.hasAttachment, toggle: () => { setFilters((f) => ({ ...f, hasAttachment: !f.hasAttachment })); setPage(1) } },
    ...(hasChildren
      ? [{ key: 'subtree', label: t('mail.filter.subtree'), on: includeSub, toggle: () => { setIncludeSub((v) => !v); setPage(1) } }]
      : []),
  ]

  const listNode = (
    <div
      ref={listRef}
      onClickCapture={onListClickCapture}
      onContextMenuCapture={onListContextMenuCapture}
      className="flex min-h-0 flex-col gap-2"
    >
      <FilterBar
        onSearch={() => {
          setPage(1)
          setSelected([])
        }}
        onReset={() => {
          setDraftFilters(EMPTY_FILTERS)
          setFilters(EMPTY_FILTERS)
          setPage(1)
        }}
      >
        <Input
          ref={searchRef}
          id="mail-search-keyword"
          className="md:w-48"
          aria-label={t('common.keyword')}
          value={draftFilters.keyword}
          onChange={(e) => setDraftFilters((d) => ({ ...d, keyword: e.target.value }))}
          placeholder={t('mail.search.keyword')}
        />
        <Input
          className="md:w-40"
          aria-label={t('mail.field.from')}
          value={draftFilters.from}
          onChange={(e) => setDraftFilters((d) => ({ ...d, from: e.target.value }))}
          placeholder={t('mail.search.sender')}
        />
        <Input
          className="md:w-40"
          type="date"
          aria-label={t('mail.search.after')}
          value={draftFilters.after ? draftFilters.after.slice(0, 10) : ''}
          onChange={(e) => setDraftFilters((d) => ({ ...d, after: e.target.value ? new Date(`${e.target.value}T00:00:00`).toISOString() : '' }))}
        />
        <Input
          className="md:w-40"
          type="date"
          aria-label={t('mail.search.before')}
          value={draftFilters.before ? draftFilters.before.slice(0, 10) : ''}
          onChange={(e) => setDraftFilters((d) => ({ ...d, before: e.target.value ? new Date(`${e.target.value}T23:59:59`).toISOString() : '' }))}
        />
        <Button type="button" variant="outline" onClick={() => { setFilters(draftFilters); setPage(1) }}>
          <Search className="me-2 h-4 w-4" aria-hidden="true" />
          {t('common.search')}
        </Button>
      </FilterBar>

      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/30 px-2 py-2">
        {chips.map((c) => (
          <button
            key={c.key}
            type="button"
            aria-pressed={c.on}
            onClick={c.toggle}
            className={cn(
              'min-h-9 rounded-full border px-3 text-xs transition-colors motion-reduce:transition-none',
              c.on
                ? 'border-primary/60 bg-primary/10 font-medium text-primary'
                : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            {c.label}
          </button>
        ))}
        <Button type="button" variant="ghost" size="sm" className="h-9" onClick={() => void refresh()}>
          <RefreshCw className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.action.refresh')}
        </Button>
        <span className="ms-auto hidden text-[11px] text-muted-foreground lg:inline">{t('mail.list.shortcuts')}</span>
      </div>

      {searchSuspect && filters.keyword.trim() ? (
        <p role="status" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          {t('mail.search.indexSuspect')}
        </p>
      ) : null}
      <DataTable
        columns={columns}
        data={rows}
        rowKey={(r) => r.primaryEmailId}
        loading={queryQ.isFetching || listQ.isFetching || (subEnabled && subtreeQ.isFetching)}
        pagination={{
          page,
          pageSize: PAGE_SIZE,
          total: subEnabled ? (subtreeQ.data?.total ?? 0) : (queryQ.data?.total ?? 0),
          onChange: (p) => {
            setPage(p)
            setSelected([])
          },
        }}
        selection={{ selected, onChange: setSelected }}
        onRowClick={(r) => void openThread(r)}
        emptyText={
          // 数据面被拒或服务挂了的时候，不许说「这里空空如也」——那等于把权限问题
          // 伪装成「这个邮箱就是没信」。两条都要判：403 先打在 Mailbox/get 上，
          // 那时邮箱列表是空的、queryQ 干脆没启用（filterCondition 为 null），
          // 只看 queryQ.isError 就会漏掉这一种，界面照旧显示成「空」。
          mailboxesQ.isError
            ? dataPlaneFailureText(mailboxesQ.error as DataPlaneErrorLike | null, t)
            : queryQ.isError
              ? dataPlaneFailureText(queryQ.error as DataPlaneErrorLike | null, t)
              : accountId
                ? filters.keyword.trim()
                  ? t('mail.list.emptySearch', { keyword: filters.keyword.trim() })
                  : t('mail.list.empty')
                : t('mail.list.noAccount')
        }
        batchActions={(ids) => (
          <Can perm="mail:use">
            <div className="flex flex-wrap items-center gap-1">
              <Button type="button" size="sm" variant="outline" onClick={() => void patchKeywords(ids, seenPatch(true))}>
                <CheckCheck className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.action.markRead')}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => void patchKeywords(ids, seenPatch(false))}>
                <MailOpen className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.action.markUnread')}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => void patchKeywords(ids, flaggedPatch(true))}>
                <Star className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.action.star')}
              </Button>
              {archiveMailbox ? (
                <Button type="button" size="sm" variant="outline" onClick={() => void moveTo(ids, archiveMailbox.id)}>
                  <Archive className="me-1 h-4 w-4" aria-hidden="true" />
                  {t('mail.action.archive')}
                </Button>
              ) : null}
              {trashMailbox ? (
                <Button type="button" size="sm" variant="outline" onClick={() => void moveTo(ids, trashMailbox.id)}>
                  <Trash2 className="me-1 h-4 w-4" aria-hidden="true" />
                  {t('mail.action.moveToTrash')}
                </Button>
              ) : null}
              <Button type="button" size="sm" variant="destructive" onClick={() => void destroy(ids)}>
                <AlertOctagon className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.action.delete')}
              </Button>
            </div>
          </Can>
        )}
      />
    </div>
  )

  const contextAllFlagged =
    !!contextMenu && contextMenu.ids.every((id) => isFlagged(emailById.get(id) ?? threadCache[id]))
  const contextMenuNode = contextMenu ? (
    <div
      ref={contextMenuRef}
      role="menu"
      aria-label={t('mail.contextMenu')}
      style={{
        left: Math.min(contextMenu.x, Math.max(8, window.innerWidth - 232)),
        top: Math.min(contextMenu.y, Math.max(8, window.innerHeight - 300)),
      }}
      className="fixed z-[60] w-56 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-xl"
    >
      <MenuAction
        icon={<MailOpen className="h-4 w-4" />}
        label={t('mail.action.open')}
        onClick={() => {
          const row = rows.find((r) => r.primaryEmailId === contextMenu.primaryId)
          setContextMenu(null)
          if (row) void openThread(row)
        }}
      />
      <Can perm="mail:use">
        <MenuAction
          icon={<CheckCheck className="h-4 w-4" />}
          label={t('mail.action.markRead')}
          onClick={() => {
            const ids = contextMenu.ids
            setContextMenu(null)
            void patchKeywords(ids, seenPatch(true))
          }}
        />
        <MenuAction
          icon={<MailX className="h-4 w-4" />}
          label={t('mail.action.markUnread')}
          onClick={() => {
            const ids = contextMenu.ids
            setContextMenu(null)
            void patchKeywords(ids, seenPatch(false))
          }}
        />
        <MenuAction
          icon={<Star className="h-4 w-4" />}
          label={contextAllFlagged ? t('mail.action.unstar') : t('mail.action.star')}
          onClick={() => {
            const ids = contextMenu.ids
            setContextMenu(null)
            void patchKeywords(ids, flaggedPatch(!contextAllFlagged))
          }}
        />
        <MenuAction
          icon={<AlarmClock className="h-4 w-4" />}
          label={t('mail.snooze.button')}
          onClick={() => {
            const items = contextMenu.ids.map((id) => ({
              emailId: id,
              subject: emailById.get(id)?.subject ?? threadCache[id]?.subject ?? '',
            }))
            setContextMenu(null)
            setSnoozeItems(items)
            setSnoozeOpen(true)
          }}
        />
        <div className="my-1 h-px bg-border" role="separator" />
        {trashMailbox ? (
          <MenuAction
            icon={<Trash2 className="h-4 w-4" />}
            label={t('mail.action.moveToTrash')}
            onClick={() => {
              const ids = contextMenu.ids
              setContextMenu(null)
              void moveTo(ids, trashMailbox.id)
            }}
          />
        ) : null}
        <MenuAction
          icon={<AlertOctagon className="h-4 w-4" />}
          label={t('mail.action.delete')}
          destructive
          onClick={() => {
            const ids = contextMenu.ids
            setContextMenu(null)
            void destroy(ids)
          }}
        />
      </Can>
    </div>
  ) : null

  const readerNode = detail ? (
    <ReaderView
      // key = 邮件 id：换邮件时整块重建一次，淡入动效只播一次（同一封刷新不重播）
      key={detail.id}
      email={detail}
      accountId={accountId}
      mailboxes={mailboxes.map((mb) => ({ id: mb.id, name: roleKeyOfMailbox(mb) ? t(roleKeyOfMailbox(mb)!) : mb.name }))}
      trashMailboxId={trashMailbox?.id ?? null}
      collapsed={collapsedForReader}
      collapsedCount={openRow?.collapsedCount ?? 0}
      onExpand={() => void expandThread()}
      onSelectCollapsed={(id) => {
        setOpenEmailId(id)
        void expandThread()
      }}
      onBack={() => setOpenEmailId(null)}
      onReply={(e, all) => reply(e, all)}
      onForward={forward}
      onToggleSeen={(e, seen) => void patchKeywords([e.id], seenPatch(seen))}
      onToggleFlag={(e, flagged) => void patchKeywords([e.id], flaggedPatch(flagged))}
      onMove={(e, target) => void moveTo([e.id], target)}
      ownAddresses={ownAddresses}
      onQuickReply={quickReply}
      busy={false}
    />
  ) : (
    <div className="flex h-full min-h-0 flex-col">
      {/* 手机上阅读区是全屏层：这里如果只放一个空状态，用户会被困在这屏（没有返回入口）。
          打开的信被轮询/别处删掉时正好会落到这一支。网页端多一个按钮无害。 */}
      {openEmailId ? (
        <Button type="button" variant="ghost" className="m-2 self-start" onClick={() => setOpenEmailId(null)}>
          {t('mail.action.back')}
        </Button>
      ) : null}
      <EmptyState className="min-h-0 flex-1" icon={<Inbox className="h-6 w-6" aria-hidden="true" />} title={t('mail.reader.selectHint')} />
    </div>
  )

  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      {usableAccounts.length > 1 ? (
        <select
          aria-label={t('mail.account.switch')}
          value={account?.stalwartAccountId ?? ''}
          onChange={(e) => {
            const id = e.target.value
            storeAccountId(id)
            setPickedAccountId(id)
            setPickedIdentityId(null)
          }}
          className="h-11 max-w-56 rounded-md border border-input bg-background px-2 text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:h-9"
        >
          {usableAccounts.map((a) => (
            <option key={a.stalwartAccountId} value={a.stalwartAccountId}>
              {a.email}
              {a.displayName && a.displayName !== a.email ? ` · ${a.displayName}` : ''}
            </option>
          ))}
        </select>
      ) : null}
      <Can perm="mail:use">
        <Button type="button" onClick={() => startCompose({})}>
          <Plus className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.action.compose')}
        </Button>
      </Can>
      {oooSupported ? (
        <Button type="button" variant="outline" onClick={() => setOooOpen(true)}>
          {t('mail.ooo.title')}
        </Button>
      ) : null}
      <Can perm="mail:use">
        <Button type="button" variant="outline" onClick={() => setScheduledOpen(true)}>
          <Clock className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.scheduledList.button')}
        </Button>
        <Button type="button" variant="outline" onClick={() => setSnoozeListOpen(true)}>
          <AlarmClock className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.snoozeList.title')}
        </Button>
      </Can>
      {selected.length > 0 ? (
        <Button type="button" variant="ghost" onClick={() => setSelected([])}>
          <X className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.action.clearSelection')}
        </Button>
      ) : null}
    </div>
  )

  // 撰写框与 OOO 抽屉必须挂在每一条渲染路径上：手机分支原来在「打开一封信」时提前 return
  // 只渲染 readerNode，结果阅读区里点「回复/转发」把 seed 写进去了、对话框却没挂载，
  // 用户看到的是「按了没反应」，必须退回列表才出得来。
  const composerNode = (
    <Composer
      open={composerOpen}
      onOpenChange={(open) => {
        setComposerOpen(open)
        if (!open) setComposerMinimized(false)
      }}
      minimized={composerMinimized}
      onMinimizedChange={setComposerMinimized}
      accountId={accountId}
      identityId={identityId}
      identities={identities}
      onIdentityChange={setPickedIdentityId}
      maxAttachmentBytes={session.data?.maxAttachmentBytes}
      draftsMailboxId={draftsMailbox?.id ?? null}
      sentMailboxId={sentMailbox?.id ?? null}
      fromAddress={{ email: chosenIdentity?.email ?? account?.email ?? session.data?.username ?? '', name: chosenIdentity?.name }}
      signature={chosenIdentity?.textSignature ?? null}
      seed={composerSeed}
      onSettled={() => void refresh()}
    />
  )
  const oooNode = <ResponsiveOoo open={oooOpen} onOpenChange={setOooOpen} accountId={accountId} />
  const scheduledNode = <ScheduledDialog open={scheduledOpen} onOpenChange={setScheduledOpen} />
  const snoozeNode = (
    <SnoozeDialog
      open={snoozeOpen}
      onOpenChange={setSnoozeOpen}
      accountId={accountId}
      items={snoozeItems}
      onDone={() => {
        setSelected([])
        void qc.invalidateQueries({ queryKey: ['mail', 'snooze'] })
        void refresh()
      }}
    />
  )
  const snoozeListNode = <SnoozeListDialog open={snoozeListOpen} onOpenChange={setSnoozeListOpen} />

  if (isMobile) {
    // 手机：卡片列表 + 全屏阅读
    if (openEmailId) {
      return (
        <>
          <div className="fixed inset-0 z-40 flex flex-col bg-background animate-in fade-in slide-in-from-bottom-4 duration-200 motion-reduce:animate-none">
            {readerNode}
          </div>
          {composerNode}
          {oooNode}
          {scheduledNode}
          {snoozeNode}
          {snoozeListNode}
          {contextMenuNode}
        </>
      )
    }
    return (
      <PageContainer>
        <PageHeader title={t('mail.menu')} description={account?.email ?? ''} actions={headerActions} />
        <details className="card-edge overflow-hidden rounded-xl border border-border bg-card" open={false}>
          <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm text-foreground transition-colors motion-reduce:transition-none hover:bg-muted">
            <Inbox className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            {mailboxId ? (byId.get(mailboxId) ? (roleKeyOfMailbox(byId.get(mailboxId)!) ? t(roleKeyOfMailbox(byId.get(mailboxId)!)!) : byId.get(mailboxId)!.name) : '') : t('mail.nav.mailboxes')}
          </summary>
          <MailboxRail
            mailboxes={mailboxes}
            activeId={mailboxId}
            loading={mailboxesQ.isLoading}
            onSelect={(id) => { setMailboxId(id); setPage(1); setSelected([]) }}
            accountId={accountId}
            onChanged={onFoldersChanged}
            onDropEmail={(ids, target) => void moveTo(ids, target)}
          />
        </details>
        {listNode}
        {composerNode}
        {oooNode}
        {scheduledNode}
        {snoozeNode}
        {snoozeListNode}
        {contextMenuNode}
      </PageContainer>
    )
  }

  return (
    <PageContainer className="max-w-none">
      <PageHeader title={t('mail.menu')} description={account?.email ?? ''} actions={headerActions} />
      <div className="grid min-h-0 grid-cols-1 gap-3 md:grid-cols-[184px_minmax(0,340px)_minmax(0,1fr)] lg:grid-cols-[208px_minmax(0,400px)_minmax(0,1fr)]">
        <aside className="glass tech-grid hidden max-h-[calc(100dvh-160px)] overflow-y-auto rounded-xl md:block">
          <MailboxRail
            mailboxes={mailboxes}
            activeId={mailboxId}
            loading={mailboxesQ.isLoading}
            onSelect={(id) => {
              setMailboxId(id)
              setPage(1)
              setSelected([])
              setOpenEmailId(null)
            }}
            accountId={accountId}
            onChanged={onFoldersChanged}
            onDropEmail={(ids, target) => void moveTo(ids, target)}
          />
        </aside>
        {/* 列表：玻璃面板包住 DataTable 自身的不透明卡片，形成前后两层 */}
        <section className="glass max-h-[calc(100dvh-160px)] min-h-0 overflow-y-auto rounded-xl p-2">
          {listNode}
        </section>
        <section className="glass max-h-[calc(100dvh-160px)] min-h-0 overflow-hidden rounded-xl">
          {readerNode}
        </section>
      </div>
      {composerNode}
      {oooNode}
      {scheduledNode}
      {snoozeNode}
      {snoozeListNode}
      {contextMenuNode}
    </PageContainer>
  )
}

/** OOO 用抽屉/弹窗承载，避免额外路由 */
function ResponsiveOoo({ open, onOpenChange, accountId }: { open: boolean; onOpenChange: (v: boolean) => void; accountId: Id | null }) {
  const { t } = useTranslation()
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={t('mail.ooo.title')} size="lg">
      <OooCard accountId={accountId} />
    </ResponsiveDialog>
  )
}
