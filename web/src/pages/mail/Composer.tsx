/**
 * 撰写 / 回复 / 转发。
 *
 * · 收件人用 token 式输入（./RecipientsInput），补全查后台用户，不实现 JMAP Contacts。
 * · 正文用框架 RichTextEditor（输出已 DOMPurify 过滤）；同时维护纯文本替身，两个 part 一起进 Email/set。
 * · 附件走原生 file input → POST /mail/blob/:accountId 拿 blobId，塞进 bodyStructure 的 parts；
 *   不自己拼 multipart，MIME 由服务端组装。
 * · 草稿自动保存：debounce 900ms + Email/set create/update + ifInState 乐观并发；
 *   UI 上有 空闲/保存中/已保存/失败可重试 四态。
 * · 发送：Email/set 建 draft → 同一批用 #创建id 引用 → EmailSubmission/set create。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, FileClock, Loader2, Paperclip, Plus, Send, Trash2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { FormLayout } from '@/framework/components/FormLayout'
import { RichTextEditor } from '@/framework/components/RichTextEditor'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { cn } from '@/lib/utils'
import {
  exceedsAttachmentLimit,
  formatBytes,
  formatFullDate,
  uploadBlob as uploadMailBlob,
  type EmailAddress,
  type EmailBodyPart,
  type Id,
} from './api'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/framework/ui/select'
import RecipientsInput from './RecipientsInput'
import { readCreatedId, saveDraft, sendFromDraft, type DraftPayload } from './jmap'

const AUTOSAVE_MS = 900

export type ComposerSaveState = 'idle' | 'saving' | 'saved' | 'error'

export interface ComposerSeed {
  /** 打开时的初值（回复 / 转发 / 继续编辑草稿都走这里） */
  to?: EmailAddress[]
  cc?: EmailAddress[]
  bcc?: EmailAddress[]
  subject?: string
  html?: string
  text?: string
  /** 被回复邮件：用于 inReplyTo / references / threadId */
  replyTo?: { messageId?: string[]; references?: string[]; threadId?: Id | null; subject?: string; sender?: EmailAddress | null; receivedAt?: string; html?: string; text?: string }
  /** 已存在的草稿：走 update 而不是 create */
  draftEmailId?: Id
  keywords?: Record<string, boolean>
}

/** 一个可选的发件身份（Identity/get 的一项） */
export type IdentityOption = { id: Id; name: string; email: string }

export interface ComposerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  accountId: Id | null
  /** 发件身份（Identity/get 的 id）；缺失时发送会给出可见提示 */
  identityId: Id | null
  /** 全部可选身份（实测：别名各算一个 Identity）。只有 1 个时不显示选择器 */
  identities?: IdentityOption[]
  onIdentityChange?: (id: Id) => void
  /** 代理下发的单附件上限（字节）。缺省时不在本地拦，交给代理拒 */
  maxAttachmentBytes?: number
  /** 草稿箱 mailboxId */
  draftsMailboxId: Id | null
  /** 发送成功后要把草稿从哪个邮箱移走（通常是已发送，或直接销毁） */
  sentMailboxId?: Id | null
  fromAddress: EmailAddress
  seed: ComposerSeed
  /** 保存/发送成功后回调（刷新列表） */
  onSettled?: () => void
  /** 记录了草稿 id，便于外部继续同一份草稿 */
  onDraftChange?: (id: Id | null) => void
}

interface PendingAttachment extends EmailBodyPart {
  /** 上传中 / 失败标记 */
  state: 'uploading' | 'done' | 'error'
  fileName: string
}

/** 引用块：textHtml 优先、回落 textPlain */
export function buildQuote(source: ComposerSeed['replyTo'], t: (k: string, o?: Record<string, unknown>) => string): { html: string; text: string } {
  if (!source) return { html: '', text: '' }
  const who = source.sender?.name || source.sender?.email || t('mail.compose.unknownSender')
  const when = formatFullDate(source.receivedAt) || ''
  const head = `${who}${when ? ` — ${when}` : ''}`
  if (source.html) {
    return {
      html: `<div class="mail-quote"><p>${head}</p><blockquote>${source.html}</blockquote></div>`,
      text: source.text || '',
    }
  }
  const quoted = (source.text || '')
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join('\n')
  return { html: '', text: `${head}\n${quoted}` }
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BR', 'TR', 'BLOCKQUOTE', 'TABLE'])

/** HTML → 纯文本替身：块级边界换行，行内空白折叠；只取文本，不解释 HTML */
export function htmlToText(html: string): string {
  if (!html) return ''
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const lines: string[] = []
  let buffer = ''
  const flush = () => {
    const line = buffer.replace(/\s+/g, ' ').trim()
    if (line) lines.push(line)
    buffer = ''
  }
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      buffer += node.nodeValue ?? ''
      return
    }
    const block = BLOCK_TAGS.has(node.nodeName.toUpperCase())
    if (block) flush()
    Array.from(node.childNodes).forEach(walk)
    if (block) flush()
  }
  walk(doc.body)
  flush()
  return lines.join('\n')
}

export function Composer({
  open,
  onOpenChange,
  accountId,
  identityId,
  draftsMailboxId,
  sentMailboxId,
  fromAddress,
  identities,
  onIdentityChange,
  maxAttachmentBytes,
  seed,
  onSettled,
  onDraftChange,
}: ComposerProps) {
  const { t } = useTranslation()
  const [to, setTo] = useState<EmailAddress[]>(seed.to ?? [])
  const [cc, setCc] = useState<EmailAddress[]>(seed.cc ?? [])
  const [bcc, setBcc] = useState<EmailAddress[]>(seed.bcc ?? [])
  const [showCcBcc, setShowCcBcc] = useState(false)
  const [subject, setSubject] = useState(seed.subject ?? '')
  const [html, setHtml] = useState(seed.html ?? '')
  const [text, setText] = useState(seed.text ?? '')
  const [attachments, setAttachments] = useState<PendingAttachment[]>([])
  /** 引用是否随这封一起发出去（回复 / 转发默认带上） */
  const [includeQuote, setIncludeQuote] = useState(true)
  const [saveState, setSaveState] = useState<ComposerSaveState>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)

  /** 已存在的草稿 id 与它的 state（ifInState 乐观并发） */
  const draftIdRef = useRef<Id | null>(seed.draftEmailId ?? null)
  const stateRef = useRef<string | null>(null)
  const saveTimer = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const seqRef = useRef(0)

  const quote = useMemo(() => buildQuote(seed.replyTo, (k, o) => t(k, o)), [seed.replyTo, t])

  // 打开时把初值灌进来（回复/转发/编辑草稿）
  useEffect(() => {
    if (!open) return
    setTo(seed.to ?? [])
    setCc(seed.cc ?? [])
    setBcc(seed.bcc ?? [])
    setSubject(seed.subject ?? '')
    setHtml(seed.html ?? '')
    setText(seed.text ?? '')
    setShowCcBcc(!!(seed.cc?.length || seed.bcc?.length))
    setIncludeQuote(true)
    draftIdRef.current = seed.draftEmailId ?? null
    stateRef.current = null
    dirtyRef.current = false
    setSaveState('idle')
    setSaveError(null)
    setAttachments([])
  }, [open, seed])

  const hasBody = html.trim().length > 0 || text.trim().length > 0

  const buildPayload = useCallback((): DraftPayload | null => {
    if (!accountId) return null
    if (!to.length && !cc.length && !bcc.length) return null
    const htmlPartId = 'alt-html'
    const textPartId = 'alt-text'
    let htmlValue = html || (text ? `<div>${text.replace(/\r?\n/g, '<br>')}</div>` : '')
    let textValue = text || htmlToText(html)
    // 引用不进编辑器：RichTextEditor 会改写 class，去掉引用时会出现删不掉的幽灵引用。
    // 改成组装 payload 时才并入，「带上 / 去掉」的开关与实际发出去的内容严格一致。
    if (includeQuote) {
      if (quote.html) htmlValue = htmlValue + quote.html
      if (quote.text) textValue = textValue + (textValue ? '\n\n' : '') + quote.text
    }
    const bodyValues: Record<string, { partId: string; value: string }> = {
      [textPartId]: { partId: textPartId, value: textValue },
      [htmlPartId]: { partId: htmlPartId, value: htmlValue },
    }
    const refs = seed.replyTo?.references ?? []
    const mid = seed.replyTo?.messageId ?? []
    return {
      subject,
      from: [fromAddress],
      to,
      cc,
      bcc,
      htmlBodyPartId: htmlPartId,
      textBodyPartId: textPartId,
      bodyValues,
      mailboxIds: draftsMailboxId ? { [draftsMailboxId]: true } : {},
      keywords: { '\\Seen': true, ...(seed.keywords ?? {}) },
      attachments: attachments
        .filter((a) => a.state === 'done')
        .map((a) => ({ blobId: a.blobId, size: a.size, type: a.type, name: a.name ?? a.fileName })),
      inReplyTo: mid,
      references: [...refs, ...mid],
      threadId: seed.replyTo?.threadId ?? null,
    }
  }, [accountId, html, text, subject, to, cc, bcc, attachments, seed.replyTo, seed.keywords, draftsMailboxId, fromAddress, includeQuote, quote.html, quote.text])

  /** 自动保存：debounce 900ms；失败置 error 态，用户可手动重试 */
  const scheduleSave = useCallback(() => {
    if (!open || !accountId) return
    dirtyRef.current = true
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      void doSave(true)
    }, AUTOSAVE_MS)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, accountId])

  const doSave = useCallback(
    async (auto: boolean): Promise<Id | null> => {
      if (!accountId) return null
      const payload = buildPayload()
      if (!payload) {
        if (!auto) toast.error(t('mail.compose.needRecipient'))
        return null
      }
      // RFC 8621：新建的 Email 必须至少在一个邮箱里，否则 Email/set 会被拒
      if (!draftsMailboxId) {
        if (!auto) toast.error(t('mail.compose.noDraftsMailbox'))
        setSaveState('error')
        setSaveError('drafts/missing')
        return null
      }
      const seq = ++seqRef.current
      setSaveState('saving')
      setSaveError(null)
      try {
        const existing = draftIdRef.current
        // 首次创建用 create + 客户端创建 id；之后一律 update 同一个草稿
        const createId = existing ? undefined : `draft-${Date.now().toString(36)}`
        const res = await saveDraft(
          accountId,
          existing ? { updateId: existing, payload } : { createId: createId!, payload },
          stateRef.current,
        )
        if (seq !== seqRef.current) return existing
        const newId = existing ?? readCreatedId(res.res.created?.[createId!]) ?? null
        if (newId) {
          draftIdRef.current = newId
          onDraftChange?.(newId)
        }
        stateRef.current = res.res.newState ?? null
        dirtyRef.current = false
        setSaveState('saved')
        return newId
      } catch (e) {
        if (seq !== seqRef.current) return draftIdRef.current
        setSaveState('error')
        setSaveError(e instanceof Error ? e.message : 'save/failed')
        if (!auto) toast.error(t('mail.compose.saveFailed'))
        return draftIdRef.current
      }
    },
    [accountId, buildPayload, draftsMailboxId, onDraftChange, t],
  )

  useEffect(() => {
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
    }
  }, [])

  const onFieldChange = <T,>(setter: (v: T) => void) => (value: T) => {
    setter(value)
    scheduleSave()
  }

  const onPickFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !accountId) return
    for (const file of Array.from(files)) {
      // 代理下发它自己的单附件上限（session 的 maxAttachmentBytes）。超限就在这里拒掉：
      // 传完 40MB 才收到一条拒绝，等于让人白等一趟上传。
      if (exceedsAttachmentLimit(file.size, maxAttachmentBytes)) {
        toast.error(t('mail.compose.attachmentTooLarge', {
          name: file.name,
          size: formatBytes(file.size),
          limit: formatBytes(maxAttachmentBytes),
        }))
        continue
      }
      const placeholder: PendingAttachment = {
        blobId: '',
        size: file.size,
        type: file.type || 'application/octet-stream',
        name: file.name,
        state: 'uploading',
        fileName: file.name,
      }
      setAttachments((list) => [...list, placeholder])
      try {
        const ref = await uploadMailBlob(accountId, file)
        setAttachments((list) =>
          list.map((a) => (a.fileName === file.name && a.state === 'uploading' ? { ...ref, state: 'done', fileName: file.name } : a)),
        )
      } catch {
        setAttachments((list) =>
          list.map((a) => (a.fileName === file.name && a.state === 'uploading' ? { ...a, state: 'error' } : a)),
        )
        // 不再自己 toast：请求没设 silent，框架已经把后端那句**具体原因**
        // （类型缺失 / 类型被禁 / 没有可信长度 / 空文件 / 超限）弹出来了。
        // 这里再补一条与原因无关的「上传失败」，等于同一件事两句话，还盖住了有用那句。
      }
      scheduleSave()
    }
    if (fileRef.current) fileRef.current.value = ''
  }

  const onSend = async () => {
    if (!accountId) return
    if (!to.length && !cc.length && !bcc.length) {
      toast.error(t('mail.compose.needRecipient'))
      return
    }
    if (!identityId) {
      toast.error(t('mail.compose.noIdentity'))
      return
    }
    const payload = buildPayload()
    if (!payload) return
    setSending(true)
    try {
      const existing = draftIdRef.current
      if (existing) {
        // 已有草稿：先把它更新成最新内容再提交。更新失败必须**中止发送**：
        // 以前这里 .catch(() => null) 把失败吞掉，结果发出的可能是编辑器里的旧版本，
        // 而用户看到的仍是「已发送」。
        await saveDraft(accountId, { updateId: existing, payload }, stateRef.current)
        await sendFromDraft(accountId, { draftEmailId: existing }, identityId, sentMailboxId ?? undefined)
      } else {
        const createId = `send-${Date.now().toString(36)}`
        await sendFromDraft(accountId, { createId, payload }, identityId, sentMailboxId ?? undefined)
      }
      dirtyRef.current = false
      toast.success(t('mail.compose.sent'))
      onSettled?.()
      onOpenChange(false)
    } catch (e) {
      const problem = e as { type?: string; detail?: string; message?: string }
      toast.error(problem?.detail || problem?.type || t('mail.compose.sendFailed'))
    } finally {
      setSending(false)
    }
  }

  const onClose = (next: boolean) => {
    if (!next && dirtyRef.current && saveState !== 'saved') {
      // 关窗前把最后一版存进草稿箱，别丢用户内容
      void doSave(true)
    }
    onOpenChange(next)
  }

  const saveBadge = (() => {
    const base =
      'flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors motion-reduce:transition-none'
    if (saveState === 'saving') {
      return (
        <span role="status" aria-live="polite" className={cn(base, 'border-border bg-muted text-muted-foreground')}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          {t('mail.compose.saving')}
        </span>
      )
    }
    if (saveState === 'saved') {
      return (
        <span role="status" aria-live="polite" className={cn(base, 'border-success/40 bg-success/10 text-success')}>
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
          {t('mail.compose.saved')}
        </span>
      )
    }
    if (saveState === 'error') {
      return (
        <span role="status" aria-live="polite" className="inline-flex">
          <button
            type="button"
            className={cn(base, 'border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15')}
            onClick={() => void doSave(false)}
          >
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
            {t('mail.compose.saveFailedRetry')}
          </button>
        </span>
      )
    }
    return (
      <span role="status" aria-live="polite" className={cn(base, 'border-border bg-muted/40 text-muted-foreground')}>
        <FileClock className="h-3.5 w-3.5" aria-hidden="true" />
        {hasBody || to.length > 0 ? t('mail.compose.unsaved') : t('mail.compose.noDraftYet')}
      </span>
    )
  })()

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onClose}
      title={draftIdRef.current ? t('mail.compose.titleDraft') : t('mail.compose.title')}
      size="xl"
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          {saveBadge}
          <div className="ms-auto flex items-center gap-2">
            <Button type="button" variant="outline" className="h-11 md:h-9" onClick={() => void doSave(false)} disabled={!accountId || sending}>
              {t('mail.compose.saveDraft')}
            </Button>
            <Button
              type="button"
              // 主按钮保持纯色：发送是高频动作，渐变留给真正的品牌位（bg-none 关掉框架默认的品牌渐变底）
              className="h-11 bg-none bg-primary text-primary-foreground shadow-sm transition-all hover:bg-primary/90 hover:shadow-glow motion-reduce:transition-none md:h-9"
              onClick={() => void onSend()}
              disabled={!accountId || sending || saveState === 'saving'}
            >
              {sending ? <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="me-1 h-4 w-4" aria-hidden="true" />}
              {t('mail.action.send')}
            </Button>
          </div>
        </div>
      }
    >
      <FormLayout className="gap-4">
        <div className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs">
          <span className="shrink-0 text-muted-foreground">{t('mail.compose.from')}</span>
          {/* 实测每个别名都会成为一个 Identity：多个身份时必须能选，否则「以别名发信」做不出来，
              而且收件人看到的 From 会与真正的发件身份不一致。只有一个身份时保持静态显示。 */}
          {(identities?.length ?? 0) > 1 && onIdentityChange ? (
            <div className="min-w-0 flex-1">
              <Select value={identityId ?? undefined} onValueChange={(v) => onIdentityChange(v)}>
                <SelectTrigger
                  className="w-full min-h-11 border-none bg-transparent px-1 text-xs shadow-none md:min-h-0"
                  aria-label={t('mail.compose.from')}
                >
                  <SelectValue placeholder={fromAddress.email} />
                </SelectTrigger>
                <SelectContent>
                  {(identities ?? []).map((i) => (
                    <SelectItem key={i.id} value={i.id}>
                      {i.email}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <span className="num min-w-0 flex-1 truncate text-foreground">{fromAddress.email}</span>
          )}
        </div>

        <div className="flex flex-col gap-3 rounded-xl border border-border bg-muted/20 p-3">
          <div className="flex flex-col gap-2">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="compose-to">
              {t('mail.field.to')}
            </label>
            <RecipientsInput
              id="compose-to"
              value={to}
              onChange={onFieldChange(setTo)}
              label={t('mail.field.to')}
              placeholder={t('mail.compose.toPlaceholder')}
            />
            <div className="flex items-center gap-2 text-xs">
              {!showCcBcc ? (
                <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => setShowCcBcc(true)}>
                  <Plus />
                  {t('mail.compose.addCcBcc')}
                </Button>
              ) : (
                <>
                  <RecipientsInput
                    value={cc}
                    onChange={onFieldChange(setCc)}
                    label={t('mail.field.cc')}
                    placeholder={t('mail.field.cc')}
                    className="flex-1"
                  />
                  <RecipientsInput
                    value={bcc}
                    onChange={onFieldChange(setBcc)}
                    label={t('mail.field.bcc')}
                    placeholder={t('mail.field.bcc')}
                    className="flex-1"
                  />
                </>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <label className="text-xs font-medium text-muted-foreground" htmlFor="compose-subject">
              {t('mail.field.subject')}
            </label>
            <Input
              id="compose-subject"
              className="min-h-11"
              value={subject}
              onChange={(e) => onFieldChange(setSubject)(e.target.value)}
              placeholder={t('mail.compose.subjectPlaceholder')}
            />
          </div>
        </div>

        {seed.replyTo && (quote.html || quote.text) ? (
          <div className="flex overflow-hidden rounded-xl border border-border bg-primary/5">
            {/* 活动条放第一个子元素：flex 会按文档方向排布，RTL 下自动落到行首 */}
            <span aria-hidden="true" className="w-0.5 shrink-0 bg-primary" />
            <div className="min-w-0 flex-1 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">{t('mail.compose.quoteAttached')}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2 text-xs"
                  aria-pressed={includeQuote}
                  onClick={() => {
                    setIncludeQuote((v) => !v)
                    scheduleSave()
                  }}
                >
                  <X className="me-1 h-3.5 w-3.5" aria-hidden="true" />
                  {includeQuote ? t('mail.compose.removeQuote') : t('mail.compose.addQuoteBack')}
                </Button>
              </div>
              {quote.html ? (
                <div className="max-h-32 overflow-y-auto text-xs text-muted-foreground [&_blockquote]:border-s-2 [&_blockquote]:border-border [&_blockquote]:ps-2">
                  <RichTextEditor value={quote.html} disabled />
                </div>
              ) : (
                <pre className="num max-h-32 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground">{quote.text}</pre>
              )}
            </div>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">{t('mail.field.body')}</span>
          <RichTextEditor
            className="min-h-56"
            value={html}
            onChange={(v) => {
              setHtml(v)
              scheduleSave()
            }}
            placeholder={t('mail.compose.bodyPlaceholder')}
          />
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/20 px-3 py-2">
            <Button
              type="button"
              variant="outline"
              className="h-11 md:h-9"
              onClick={() => fileRef.current?.click()}
              disabled={!accountId}
            >
              <Paperclip className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.compose.addAttachment')}
            </Button>
            <input
              ref={fileRef}
              type="file"
              multiple
              className="sr-only"
              aria-label={t('mail.compose.addAttachment')}
              onChange={(e) => void onPickFiles(e.target.files)}
            />
            {/* 上限由代理下发，说清楚比让人试错便宜：超限的文件在本地就拒，不白跑一趟上传 */}
            {maxAttachmentBytes ? (
              <span className="text-xs text-muted-foreground">{t('mail.compose.attachmentLimit', { limit: formatBytes(maxAttachmentBytes) })}</span>
            ) : null}
            {saveError ? <span className="num min-w-0 max-w-full truncate text-xs text-destructive">{saveError}</span> : null}
          </div>
          {attachments.length > 0 ? (
            <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {attachments.map((a, i) => (
                <li
                  key={`${a.fileName}-${i}`}
                  className={cn(
                    'flex min-h-11 items-center gap-2 rounded-xl border border-border bg-background/60 px-3 py-2 text-sm transition-colors motion-reduce:transition-none',
                    a.state === 'error' && 'border-destructive/50 bg-destructive/10',
                    a.state === 'done' && 'border-success/30',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{a.fileName}</span>
                  <span className="num shrink-0 text-xs text-muted-foreground">{formatBytes(a.size)}</span>
                  {a.state === 'uploading' ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" /> : null}
                  {a.state === 'done' ? <Check className="h-4 w-4 shrink-0 text-success" aria-hidden="true" /> : null}
                  {a.state === 'error' ? <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden="true" /> : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 text-muted-foreground"
                    aria-label={t('mail.compose.removeAttachment')}
                    onClick={() => {
                      setAttachments((list) => list.filter((_, idx) => idx !== i))
                      scheduleSave()
                    }}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </FormLayout>
    </ResponsiveDialog>
  )
}

export default Composer
