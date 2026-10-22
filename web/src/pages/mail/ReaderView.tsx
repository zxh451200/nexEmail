/**
 * 阅读区：一封邮件的完整呈现（头部、正文安全渲染、附件、回复/转发）。
 *
 * 引用文本从这里取：html 部件优先、回落纯文本部件，交给 Composer 拼引用块 —— 不在这里做 MIME。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowLeft,
  Code2,
  Copy,
  Download,
  File,
  FileDown,
  FileText,
  Forward,
  Image as ImageIcon,
  Loader2,
  MailOpen,
  MailX,
  Paperclip,
  Printer,
  Reply,
  Send,
  Star,
  CornerDownRight,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Textarea } from '@/framework/ui/textarea'
import { cn } from '@/lib/utils'
import {
  addressesText,
  attachmentObjectUrl,
  bodyPartText,
  displayNameOf,
  formatBytes,
  formatFullDate,
  inlineImageDataUrl,
  isFlagged,
  isUnread,
  keywordsLabel,
  revokeObjectUrl,
  type Email,
  type EmailBodyPart,
  type Id,
} from './api'
import { attachmentPartsOf, emlFileName, previewKind, previewTextTooLarge, type PreviewKind } from './attachments'
import { headerRows, headerText } from './headers'
import { senderRelation } from './sender'
import { textToHtml } from './composebody'
import { printHeaderHtml } from './print'
import { buildMailDoc, sanitizeMailHtml } from './mailHtml'
import { MailHtmlView } from './MailHtmlView'
import { ThreadCollapse } from './ThreadCollapse'
import { fetchEmailBody, getEmails } from './jmap'

export interface ReaderViewProps {
  email: Email | null
  /** 当前线程里被折叠的旧邮件（单层折叠：点开后由父组件按需 Email/get 补齐） */
  collapsed: Email[]
  collapsedCount: number
  onExpand?: () => void
  onSelectCollapsed?: (id: Id) => void
  onBack?: () => void
  onReply?: (email: Email, all: boolean) => void
  onForward?: (email: Email) => void
  onToggleSeen?: (email: Email, seen: boolean) => void
  onToggleFlag?: (email: Email, flagged: boolean) => void
  onMove?: (email: Email, mailboxId: Id) => void
  trashMailboxId?: Id | null
  mailboxes?: Array<{ id: Id; name: string }>
  accountId: Id | null
  /** 本账号与别名的地址：用于外部发件人提示 */
  ownAddresses?: Array<string | null | undefined>
  /** 快速回复：返回 true 表示已提交并可以清空输入 */
  onQuickReply?: (email: Email, text: string) => Promise<boolean>
  busy?: boolean
  className?: string
}

interface AttachmentPreview {
  part: EmailBodyPart
  kind: PreviewKind
  loading: boolean
  url?: string | null
  text?: string | null
  error?: 'failed' | 'tooLarge'
}

/**
 * 正文是一条异步查询：实测正常模式的 Stalwart `Email/get.bodyValues` 恒为空 map，
 * 正文只在 `textBody`/`htmlBody` 各部件的 `blobId` 里，要逐个下载（取法见 ./bodies.ts）。
 * 原来的 `pickBodyParts` 只查 `bodyValues`，所以在任何一台健康服务器上阅读区都是空白。
 *
 * 缓存键带上 `size`：草稿每次存盘 size 都会变，只按 id 缓存会让人读到上一版正文。
 */
function useEmailBody(accountId: Id | null, email: Email | null) {
  return useQuery({
    queryKey: ['mail', 'body', accountId, email?.id, email?.size],
    enabled: !!accountId && !!email?.id,
    queryFn: () => fetchEmailBody(accountId!, email as Email),
  })
}

/** 内联图片：bodyStructure / textBody / htmlBody 之外的 attachments 里带 cid 的部分 */
export function inlinePartsOf(email: Email | null | undefined): EmailBodyPart[] {
  if (!email) return []
  const all: EmailBodyPart[] = [...(email.attachments ?? []), ...(email.bodyStructure?.subParts ?? [])]
  return all.filter((p) => !!p.cid && /^image\//i.test(p.type ?? ''))
}

/** 发件人首字母（仅用于头部头像占位，取显示名或地址的第一个字符） */
function senderInitial(name: string): string {
  const s = name.trim()
  if (!s) return '?'
  // CJK 名取第一个汉字，拉丁名取首字母大写
  return /[a-zA-Z]/.test(s[0]) ? s[0].toUpperCase() : s[0]
}

export function ReaderView({
  email,
  collapsed,
  collapsedCount,
  onExpand,
  onSelectCollapsed,
  onBack,
  onReply,
  onForward,
  onToggleSeen,
  onToggleFlag,
  onMove,
  trashMailboxId,
  mailboxes = [],
  accountId,
  ownAddresses = [],
  onQuickReply,
  busy,
  className,
}: ReaderViewProps) {
  const { t, i18n } = useTranslation()
  const [quickText, setQuickText] = useState('')
  const [quickBusy, setQuickBusy] = useState(false)

  const bodyQ = useEmailBody(accountId, email)
  const body = useMemo(() => bodyQ.data ?? { html: '', text: '' }, [bodyQ.data])
  const inline = useMemo(() => inlinePartsOf(email), [email])

  // 内联图片必须转 data: URL —— sandbox iframe 没有 allow-same-origin，是独立源，
  // 父页面造的 blob: URL 在里面取不到。
  const [cidUrls, setCidUrls] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!accountId || inline.length === 0) {
      setCidUrls({})
      return
    }
    let live = true
    void (async () => {
      const next: Record<string, string> = {}
      for (const p of inline) {
        const key = (p.cid ?? '').replace(/^<|>$/g, '')
        if (!key || !p.blobId) continue
        const url = await inlineImageDataUrl(accountId, { blobId: p.blobId, type: p.type, name: p.name ?? `${key}.png` })
        if (url) next[key] = url
      }
      if (live) setCidUrls(next)
    })()
    return () => {
      live = false
    }
  }, [accountId, inline])

  const resolveCid = useCallback(
    (cid: string): string | null => cidUrls[cid.replace(/^<|>$/g, '')] ?? null,
    [cidUrls],
  )

  const attachments = useMemo(() => attachmentPartsOf(email), [email])

  const [headersOpen, setHeadersOpen] = useState(false)
  const [preview, setPreview] = useState<AttachmentPreview | null>(null)
  const [downloadingAll, setDownloadingAll] = useState(false)
  const previewSeq = useRef(0)

  // object URL 跟预览生命周期走：换一张/关窗都收回，不让大图一直占内存。
  useEffect(() => {
    const url = preview?.url ?? null
    return () => {
      if (url) revokeObjectUrl(url)
    }
  }, [preview?.url])

  // 下载只能走 axios：浏览器导航带不上 NexAdmin 的 Authorization 头。
  const downloadBlob = useCallback(
    async (blob: { blobId: Id; type?: string; name?: string | null }, filename: string): Promise<boolean> => {
      if (!accountId) return false
      try {
        const url = await attachmentObjectUrl(accountId, blob)
        if (!url) {
          toast.info(t('mail.reader.downloadNeedsBackend'))
          return false
        }
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        document.body.appendChild(a)
        a.click()
        a.remove()
        revokeObjectUrl(url)
        return true
      } catch {
        toast.error(t('mail.reader.downloadFailed'))
        return false
      }
    },
    [accountId, t],
  )

  const downloadAttachment = useCallback(
    (att: EmailBodyPart) => downloadBlob(att, att.name ?? String(att.blobId)),
    [downloadBlob],
  )

  const closePreview = useCallback(() => {
    previewSeq.current += 1
    setPreview(null)
  }, [])

  const openPreview = useCallback(
    async (att: EmailBodyPart) => {
      const kind = previewKind(att)
      if (kind === 'none') {
        void downloadAttachment(att)
        return
      }
      if (!accountId) {
        toast.info(t('mail.reader.downloadNeedsBackend'))
        return
      }
      const seq = ++previewSeq.current
      setPreview({ part: att, kind, loading: true })
      if (kind === 'text') {
        if (previewTextTooLarge(att.size)) {
          if (seq === previewSeq.current) setPreview({ part: att, kind, loading: false, error: 'tooLarge' })
          return
        }
        try {
          const text = await bodyPartText(accountId, att)
          if (seq === previewSeq.current) setPreview({ part: att, kind, loading: false, text })
        } catch {
          if (seq === previewSeq.current) setPreview({ part: att, kind, loading: false, error: 'failed' })
        }
        return
      }
      try {
        const url = await attachmentObjectUrl(accountId, att)
        if (seq !== previewSeq.current) {
          revokeObjectUrl(url)
          return
        }
        if (!url) setPreview({ part: att, kind, loading: false, error: 'failed' })
        else setPreview({ part: att, kind, loading: false, url })
      } catch {
        if (seq === previewSeq.current) setPreview({ part: att, kind, loading: false, error: 'failed' })
      }
    },
    [accountId, downloadAttachment, t],
  )

  const downloadAll = useCallback(async () => {
    if (attachments.length === 0 || downloadingAll) return
    setDownloadingAll(true)
    let ok = 0
    try {
      for (const att of attachments) {
        if (await downloadAttachment(att)) ok += 1
        // 连续触发浏览器下载要留间隔，否则后面几个会被当成弹窗拦掉
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    } finally {
      setDownloadingAll(false)
    }
    if (ok === attachments.length) toast.success(t('mail.reader.downloadAllDone', { n: ok }))
    else toast.warning(t('mail.reader.downloadAllPartial', { n: attachments.length, failed: attachments.length - ok }))
  }, [attachments, downloadAttachment, downloadingAll, t])

  const downloadRaw = useCallback(async () => {
    if (!email || !accountId) return
    let blobId = email.blobId ?? null
    // 阅读区可能先拿到列表行（没有 blobId），别把“还没取到”说成“服务器没有”。
    if (!blobId) {
      try {
        const [full] = await getEmails(accountId, [email.id], { properties: ['id', 'blobId'], fetchBodyValues: false })
        blobId = full?.blobId ?? null
      } catch {
        // 取不到就按不可用交代，下面统一提示
      }
    }
    if (!blobId) {
      toast.info(t('mail.reader.rawUnavailable'))
      return
    }
    const filename = emlFileName(email.subject, email.id)
    await downloadBlob({ blobId, type: 'message/rfc822', name: filename }, filename)
  }, [accountId, downloadBlob, email, t])

  if (!email) {
    return (
      <div className={cn('flex h-full items-center justify-center p-6 text-sm text-muted-foreground', className)}>
        {t('mail.reader.selectHint')}
      </div>
    )
  }

  const sender = email.from?.[0]
  const seen = !isUnread(email)
  const flagged = isFlagged(email)
  const senderName = displayNameOf(sender, t('mail.list.unknownSender'))
  const relation = senderRelation(sender, ownAddresses)
  const rawHeaders = headerRows(email.headers)

  const submitQuickReply = async () => {
    const text = quickText.trim()
    if (!text || quickBusy || !onQuickReply) return
    setQuickBusy(true)
    try {
      const ok = await onQuickReply(email, text)
      if (ok) setQuickText('')
    } finally {
      setQuickBusy(false)
    }
  }

  const copyHeaders = async () => {
    try {
      await navigator.clipboard.writeText(headerText(rawHeaders))
      toast.success(t('mail.reader.copied'))
    } catch {
      toast.error(t('mail.reader.copyFailed'))
    }
  }

  /**
   * 新窗口打印：正文复用阅读区的清洗管线（远程图仍按未授权处理），
   * 头部由我们自己的转义函数拼，不把主题/显示名当 HTML。
   */
  const printMail = () => {
    if (!bodyQ.isSuccess) return
    const source = body.html ? body.html : textToHtml(body.text)
    const sanitized = sanitizeMailHtml(source, { loadRemoteImages: false, resolveCid })
    const header = printHeaderHtml({
      subject: email.subject || t('mail.list.noSubject'),
      from: senderName,
      to: addressesText(email.to, t('mail.list.unknownRecipient')),
      date: formatFullDate(email.receivedAt, i18n.language),
      labels: { from: t('mail.field.from'), to: t('mail.field.to'), date: t('mail.reader.printDate') },
    })
    const content = header + (sanitized.html || `<p>${t('mail.reader.emptyBody')}</p>`)
    const doc = buildMailDoc(content).replace(
      '</head>',
      '<style>@media print{body{padding:0}header{margin-bottom:20px}}</style></head>',
    )
    const win = window.open('', '_blank')
    if (!win) {
      toast.error(t('mail.reader.printBlocked'))
      return
    }
    win.document.open()
    win.document.write(doc)
    win.document.close()
    win.focus()
    win.setTimeout(() => win.print(), 200)
  }

  return (
    <article
      className={cn(
        // 换邮件时由父层用 key 重建，这里只播一次淡入 + 轻微上移
        'flex h-full min-h-0 flex-col gap-3 p-2 animate-in fade-in slide-in-from-bottom-2 duration-300 motion-reduce:animate-none md:p-3',
        className,
      )}
    >
      <header className="card-edge shrink-0 rounded-xl border border-border bg-card p-3 md:p-4">
        <div className="flex items-start gap-2 md:gap-3">
          {onBack ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-11 w-11 shrink-0 md:hidden"
              aria-label={t('mail.action.back')}
              onClick={onBack}
            >
              <ArrowLeft className="h-5 w-5" aria-hidden="true" />
            </Button>
          ) : null}
          <span
            aria-hidden="true"
            className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-gradient text-sm font-semibold text-primary-foreground shadow-sm"
          >
            {senderInitial(senderName)}
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold text-foreground md:text-lg">{email.subject || t('mail.list.noSubject')}</h2>
            <p className="mt-1 truncate text-sm text-foreground">{senderName}</p>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {t('mail.field.to')}: {addressesText(email.to, t('mail.list.unknownRecipient'))}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            {keywordsLabel(email.keywords, t).length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1">
                {keywordsLabel(email.keywords, t).map((label) => (
                  <span key={label} className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                    {label}
                  </span>
                ))}
              </div>
            ) : null}
            <time className="num text-xs text-muted-foreground">{formatFullDate(email.receivedAt, i18n.language)}</time>
            <span className="num text-xs text-muted-foreground">{formatBytes(email.size)}</span>
          </div>
        </div>

        {relation.kind === 'external' || relation.kind === 'spoof' ? (
          <p
            role="note"
            className={cn(
              'mt-3 rounded-lg border px-3 py-2 text-xs',
              relation.kind === 'spoof'
                ? 'border-destructive/40 bg-destructive/10 text-destructive'
                : 'border-warning/40 bg-warning/10 text-foreground',
            )}
          >
            <span className="font-medium">
              {relation.kind === 'spoof' ? t('mail.reader.spoofTitle') : t('mail.reader.externalTitle')}
            </span>{' '}
            {relation.kind === 'spoof'
              ? t('mail.reader.spoofBody', { domain: relation.domain ?? '', address: sender?.email ?? '' })
              : t('mail.reader.externalBody', { domain: relation.domain ?? '' })}
          </p>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-border/60 pt-3">
          <Can perm="mail:use">
            <Button type="button" size="sm" variant="outline" className="h-11 md:h-9" onClick={() => onReply?.(email, false)} disabled={busy}>
              <Reply className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.action.reply')}
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-11 md:h-9" onClick={() => onReply?.(email, true)} disabled={busy}>
              <CornerDownRight className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.action.replyAll')}
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-11 md:h-9" onClick={() => onForward?.(email)} disabled={busy}>
              <Forward className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.action.forward')}
            </Button>
          </Can>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-11 w-11 md:h-9 md:w-9"
            aria-pressed={flagged}
            aria-label={flagged ? t('mail.action.unstar') : t('mail.action.star')}
            onClick={() => onToggleFlag?.(email, !flagged)}
          >
            <Star className={cn('h-4 w-4', flagged && 'fill-current text-warning')} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-11 w-11 md:h-9 md:w-9"
            aria-pressed={seen}
            aria-label={seen ? t('mail.action.markUnread') : t('mail.action.markRead')}
            onClick={() => onToggleSeen?.(email, !seen)}
          >
            {seen ? <MailX className="h-4 w-4" aria-hidden="true" /> : <MailOpen className="h-4 w-4" aria-hidden="true" />}
          </Button>
          {onMove && mailboxes.length > 0 ? (
            <select
              aria-label={t('mail.action.moveTo')}
              className="h-11 min-w-32 rounded-md border border-input bg-background px-2 text-sm text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:h-9"
              value=""
              onChange={(e) => {
                const id = e.target.value
                if (id) onMove(email, id)
              }}
            >
              <option value="">{t('mail.action.moveTo')}</option>
              {mailboxes
                .filter((mb) => mb.id !== trashMailboxId)
                .map((mb) => (
                  <option key={mb.id} value={mb.id}>
                    {mb.name}
                  </option>
                ))}
              {trashMailboxId ? (
                <option value={trashMailboxId}>{t('mail.action.moveToTrash')}</option>
              ) : null}
            </select>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-11 md:h-9"
            onClick={() => setHeadersOpen(true)}
            aria-label={t('mail.reader.headers')}
          >
            <Code2 className="me-1 h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">{t('mail.reader.headers')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-11 md:h-9"
            onClick={printMail}
            disabled={!bodyQ.isSuccess}
            aria-label={t('mail.reader.print')}
          >
            <Printer className="me-1 h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">{t('mail.reader.print')}</span>
          </Button>
        </div>
      </header>

      {collapsedCount > 0 ? (
        <ThreadCollapse emails={collapsed} count={collapsedCount} onSelect={onSelectCollapsed} onExpand={onExpand} />
      ) : null}

      <div className="card-edge min-h-0 flex-1 overflow-y-auto rounded-xl border border-border bg-card p-3 md:p-4">
        {/* 正文是按部件下载的，取不到时必须说清是哪一步没成，不能留一片空白让人以为信本来就没内容 */}
        {bodyQ.isPending ? (
          <p role="status" aria-live="polite" className="mb-2 text-xs text-muted-foreground">
            {t('mail.reader.bodyLoading')}
          </p>
        ) : null}
        {bodyQ.isError ? (
          <p role="alert" className="mb-2 text-xs text-destructive">
            {t('mail.reader.bodyFailed')}
          </p>
        ) : null}
        {/* 只有真的取到正文（isSuccess）才让渲染器说话：
            加载中/失败时 text 是空的，渲染器会补一句"这封邮件没有正文"，
            与上面那条"取正文失败"自相矛盾，等于把服务器问题说成邮件本身没内容。 */}
        {bodyQ.isSuccess ? (
        <MailHtmlView
          html={body.html}
          text={body.text}
          senderEmail={sender?.email ?? null}
          resolveCid={resolveCid}
          title={email.subject || t('mail.reader.htmlTitle')}
        />
        ) : null}

        {attachments.length > 0 ? (
          <section className="mt-4" aria-label={t('mail.reader.attachments')}>
            <div className="mb-2 flex items-center gap-1.5">
              <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
                {t('mail.reader.attachments')} ({attachments.length})
              </h3>
              {attachments.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ms-auto h-8 px-2 text-xs"
                  onClick={() => void downloadAll()}
                  disabled={downloadingAll}
                >
                  {downloadingAll ? (
                    <Loader2 className="me-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="me-1 h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {t('mail.reader.downloadAll')}
                </Button>
              ) : null}
            </div>
            <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {attachments.map((att, i) => {
                const kind = previewKind(att)
                const Icon = kind === 'image' ? ImageIcon : kind === 'text' ? FileText : File
                const name = att.name || t('mail.reader.unnamedAttachment')
                return (
                  <li
                    key={`${att.blobId}-${i}`}
                    className="flex min-h-11 items-center gap-1 rounded-xl border border-border bg-background/60"
                  >
                    <button
                      type="button"
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-start text-sm text-foreground transition-colors hover:text-primary motion-reduce:transition-none"
                      onClick={() => void openPreview(att)}
                      title={kind === 'none' ? t('mail.reader.download') : t('mail.reader.preview')}
                    >
                      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{name}</span>
                    </button>
                    <span className="num shrink-0 text-xs text-muted-foreground">{formatBytes(att.size)}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="me-1 h-11 w-11 shrink-0 md:h-9 md:w-9"
                      aria-label={t('mail.reader.download')}
                      onClick={() => void downloadAttachment(att)}
                    >
                      <Download className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </li>
                )
              })}
            </ul>
          </section>
        ) : null}
      </div>

      <Can perm="mail:use">
        <section
          className="card-edge shrink-0 rounded-xl border border-border bg-card p-3"
          aria-label={t('mail.quickReply.title')}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1">
            <span className="text-xs font-medium text-muted-foreground">
              {t('mail.quickReply.title')} · {t('mail.quickReply.to', { name: senderName })}
            </span>
            <span className="text-[11px] text-muted-foreground">{t('mail.quickReply.hint')}</span>
          </div>
          <Textarea
            className="min-h-20"
            value={quickText}
            onChange={(e) => setQuickText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void submitQuickReply()
              }
            }}
            placeholder={t('mail.quickReply.placeholder')}
            aria-label={t('mail.quickReply.title')}
            disabled={quickBusy}
          />
          <div className="mt-2 flex justify-end">
            <Button
              type="button"
              className="h-11 md:h-9"
              onClick={() => void submitQuickReply()}
              disabled={quickBusy || !quickText.trim() || !onQuickReply}
            >
              {quickBusy ? <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="me-1 h-4 w-4" aria-hidden="true" />}
              {t('mail.action.send')}
            </Button>
          </div>
        </section>
      </Can>

      <ResponsiveDialog
        open={headersOpen}
        onOpenChange={setHeadersOpen}
        title={t('mail.reader.headersTitle')}
        size="lg"
        footer={
          <div className="flex w-full flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => void copyHeaders()} disabled={rawHeaders.length === 0}>
              <Copy className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.reader.copy')}
            </Button>
            <Button type="button" variant="outline" onClick={() => void downloadRaw()}>
              <FileDown className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.reader.rawDownload')}
            </Button>
          </div>
        }
      >
        <div className="p-1">
          {rawHeaders.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('mail.reader.headersEmpty')}</p>
          ) : (
            <dl className="flex flex-col gap-1.5 text-xs">
              {rawHeaders.map((row) =>
                row.values.map((value, i) => (
                  <div
                    key={`${row.name}-${i}`}
                    className="grid gap-0.5 rounded-lg border border-border bg-muted/20 p-2 md:grid-cols-[150px_minmax(0,1fr)] md:gap-2"
                  >
                    <dt className="num font-medium text-muted-foreground">{row.name}</dt>
                    <dd className="num whitespace-pre-wrap break-all text-foreground">{value}</dd>
                  </div>
                )),
              )}
            </dl>
          )}
        </div>
      </ResponsiveDialog>

      <ResponsiveDialog
        open={!!preview}
        onOpenChange={(open) => {
          if (!open) closePreview()
        }}
        title={preview?.part.name || t('mail.reader.unnamedAttachment')}
        size="xl"
        footer={
          preview ? (
            <div className="flex w-full justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => void downloadAttachment(preview.part)}>
                <Download className="me-1 h-4 w-4" aria-hidden="true" />
                {t('mail.reader.download')}
              </Button>
            </div>
          ) : null
        }
      >
        <div className="flex min-h-32 items-center justify-center p-1">
          {preview?.loading ? (
            <p role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t('mail.reader.previewLoading')}
            </p>
          ) : null}
          {preview?.error === 'tooLarge' ? (
            <p role="alert" className="text-sm text-muted-foreground">{t('mail.reader.previewTooLarge')}</p>
          ) : null}
          {preview?.error === 'failed' ? (
            <p role="alert" className="text-sm text-destructive">{t('mail.reader.previewFailed')}</p>
          ) : null}
          {preview?.kind === 'image' && preview.url ? (
            <img
              src={preview.url}
              alt={preview.part.name || t('mail.reader.unnamedAttachment')}
              className="mx-auto max-h-[65dvh] max-w-full rounded-lg object-contain"
            />
          ) : null}
          {preview?.kind === 'pdf' && preview.url ? (
            <iframe
              src={preview.url}
              title={preview.part.name || t('mail.reader.unnamedAttachment')}
              className="h-[65dvh] w-full rounded-lg border border-border bg-background"
            />
          ) : null}
          {preview?.kind === 'text' && preview.text != null ? (
            preview.text ? (
              <pre className="num max-h-[65dvh] w-full overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/30 p-3 text-xs text-foreground">
                {preview.text}
              </pre>
            ) : (
              <p className="text-sm text-muted-foreground">{t('mail.reader.emptyPreview')}</p>
            )
          ) : null}
        </div>
      </ResponsiveDialog>
    </article>
  )
}

export default ReaderView
