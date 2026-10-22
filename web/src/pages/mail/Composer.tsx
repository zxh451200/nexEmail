/**
 * 撰写 / 回复 / 转发。
 *
 * · 收件人用 token 式输入（./RecipientsInput），补全查后台用户，不实现 JMAP Contacts。
 * · 正文用框架 RichTextEditor（输出已 DOMPurify 过滤）；同时维护纯文本替身，两个 part 一起进 Email/set。
 * · 附件走原生 file input → POST /mail/blob/:accountId 拿 blobId，塞进 bodyStructure 的 parts；
 *   不自己拼 multipart，MIME 由服务端组装。
 * · 草稿自动保存：debounce 900ms + Email/set create/update + ifInState 乐观并发；
 *   ifInState 冲突（stateMismatch）会丢掉过期 token 并不带 ifInState 重试一次，冲突与失败都要让人看见；
 *   UI 上有 空闲/保存中/已保存/失败可重试 四态。
 * · 发送：Email/set 建 draft → 同一批用 #创建id 引用 → EmailSubmission/set create。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, Clock, FileClock, Loader2, Minimize2, Paperclip, PenLine, Plus, Send, Trash2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { FormLayout } from '@/framework/components/FormLayout'
import { RichTextEditor } from '@/framework/components/RichTextEditor'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Textarea } from '@/framework/ui/textarea'
import { cn } from '@/lib/utils'
import {
  createdIdOf,
  createScheduledSend,
  deliverySummary,
  exceedsAttachmentLimit,
  formatBytes,
  formatFullDate,
  reasonKey,
  uploadBlob as uploadMailBlob,
  type EmailAddress,
  type EmailBodyPart,
  type Id,
} from './api'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/framework/ui/select'
import RecipientsInput from './RecipientsInput'
import { saveDraft, sendFromDraft, type DraftPayload, type SetResponseLike } from './jmap'
import { appendSignature, bodyHasSignature, signatureParts } from './signature'
import { bodySource, textToHtml } from './composebody'
import { shouldWarnMissingAttachment } from './composecheck'

const AUTOSAVE_MS = 900
/** 发送前撤销窗口：草稿先落盘，倒计时结束才提交 */
const UNDO_SEND_MS = 5000

function localDateTimeInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

export type ComposerSaveState = 'idle' | 'saving' | 'saved' | 'error'

/**
 * ifInState 乐观并发冲突的判定（读码确认过的字符串形态，都走 ApiError.message）：
 *  · 方法级 problem：`callOne` 抛 `new ApiError(500, problem.type)`，RFC 8620 的类型是
 *    `urn:ietf:params:jmap:core:stateMismatch`（本地 mock 与 Stalwart 同形，见 mail.mock.ts:579）；
 *  · 对象级失败：`saveDraft` 把 `setWriteFailed` / `createdIdOf` 的 reason 当 message 抛出，
 *    reason 取的是 notCreated/notUpdated 里的 `type`，本项目里另一处写法是 `ifInStateMismatch`
 *    （keywords.test.ts:109）；
 *  · 代理层原样转发 problem.type，没有改名（`internal/mail` 里搜不到 stateMismatch 的映射表）。
 * 于是按「包含」宽松匹配这几种拼法（statemismatch / state-mismatch / state_mismatch / ifInState），
 * 大小写无关；判不出来就当普通失败，宁可多提示一次也不要留过期 token。
 */
export function isStateMismatch(e: unknown): boolean {
  const msg = (e instanceof Error ? e.message : String(e ?? '')).toLowerCase()
  return (
    msg.includes('statemismatch') ||
    msg.includes('state-mismatch') ||
    msg.includes('state_mismatch') ||
    msg.includes('ifinstat')
  )
}

/** 写草稿的结果：ok=false 一定带可展示的原因；conflicted 表示本次曾丢掉过期 token 重试；
 *  leftover=true 表示这次是重建（建新的+删旧的），但旧的那份没删掉 ⇒ 草稿箱里多出一封 */
type DraftWriteResult =
  | { ok: true; res: SetResponseLike; emailId: Id | null; conflicted: boolean; leftover: boolean }
  | { ok: false; reason: string; conflicted: boolean }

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
export type IdentityOption = { id: Id; name: string; email: string; textSignature?: string | null }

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
  /** 最小化状态由父层持有：再点「写邮件」时父层可以展开它而不是重置内容 */
  minimized?: boolean
  onMinimizedChange?: (minimized: boolean) => void
  /** 草稿箱 mailboxId */
  draftsMailboxId: Id | null
  /** 发送成功后要把草稿从哪个邮箱移走（通常是已发送，或直接销毁） */
  sentMailboxId?: Id | null
  fromAddress: EmailAddress
  /** 当前发件身份的签名原文（textSignature）；空串/缺省表示没有签名 */
  signature?: string | null
  seed: ComposerSeed
  /** 保存/发送成功后回调（刷新列表） */
  onSettled?: () => void
  /** 记录了草稿 id，便于外部继续同一份草稿 */
  onDraftChange?: (id: Id | null) => void
}

interface PendingAttachment extends EmailBodyPart {
  /** 同一次选择里可能有两份同名文件，回填必须按这个唯一 id，不能按文件名 */
  uid: string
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
  minimized = false,
  onMinimizedChange,
  seed,
  signature: signatureRaw,
  onSettled,
  onDraftChange,
}: ComposerProps) {
  const { t, i18n } = useTranslation()
  const confirm = useConfirm()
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
  /** 用户对签名的选择；null = 按“草稿里是否已有签名”取默认值 */
  const [signatureChoice, setSignatureChoice] = useState<boolean | null>(null)
  /** 纯文本编辑模式：编辑 text，发送时再转成转义后的 HTML */
  const [plainText, setPlainText] = useState(false)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [scheduleAt, setScheduleAt] = useState(() => localDateTimeInput(new Date(Date.now() + 3600_000)))
  const [saveState, setSaveState] = useState<ComposerSaveState>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)

  /** 已存在的草稿 id 与它的 state（ifInState 乐观并发；冲突即清零，下一次不带 token 重试） */
  const draftIdRef = useRef<Id | null>(seed.draftEmailId ?? null)
  const stateRef = useRef<string | null>(null)
  const saveTimer = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const seqRef = useRef(0)
  /** 草稿写入的串行闸：见 writeDraft 的注释 */
  const writeChain = useRef<Promise<void>>(Promise.resolve())
  /** 撤销发送的倒计时；非空时内容锁定，关闭被拦下 */
  const pendingSendRef = useRef<number | null>(null)
  const formRef = useRef<HTMLDivElement | null>(null)

  const quote = useMemo(() => buildQuote(seed.replyTo, (k, o) => t(k, o)), [seed.replyTo, t])
  const signature = useMemo(() => signatureParts(signatureRaw), [signatureRaw])
  // 续写草稿时，正文里已经存过签名（保存时签名是拼进 payload 的）→ 默认不再追加一份。
  const signatureInSeed = useMemo(
    () => bodyHasSignature(seed.html ?? '', seed.text ?? '', signature),
    [seed.html, seed.text, signature],
  )
  const includeSignature = signature ? (signatureChoice ?? !signatureInSeed) : false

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
    setSignatureChoice(null)
    setPlainText(false)
    setScheduleOpen(false)
    setScheduleAt(localDateTimeInput(new Date(Date.now() + 3600_000)))
    draftIdRef.current = seed.draftEmailId ?? null
    stateRef.current = null
    dirtyRef.current = false
    setSaveState('idle')
    setSaveError(null)
    setAttachments([])
  }, [open, seed])

  // 倒计时/提交期间锁住正文与收件人，避免用户在“已保存待发送”的 5 秒里继续改内容。
  useEffect(() => {
    const el = formRef.current
    if (!el) return
    if (sending) {
      el.setAttribute('inert', '')
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    } else {
      el.removeAttribute('inert')
    }
  }, [sending])

  useEffect(
    () => () => {
      if (pendingSendRef.current) {
        window.clearTimeout(pendingSendRef.current)
        pendingSendRef.current = null
      }
    },
    [],
  )

  const hasBody = html.trim().length > 0 || text.trim().length > 0

  // requireRecipients 只对**发送**成立：JMAP 的草稿本来就可以没有收件人。
  // 以前这个函数只服务发送，要求收件人是对的；后来它也被"自动存草稿/关窗存盘"复用，
  // 于是一封只写了主题的草稿永远存不进草稿箱——自动保存静默失败，关窗还会弹"保存失败"。
  const buildPayload = useCallback((requireRecipients: boolean): DraftPayload | null => {
    if (!accountId) return null
    if (requireRecipients && !to.length && !cc.length && !bcc.length) return null
    const htmlPartId = 'alt-html'
    const textPartId = 'alt-text'
    const source = bodySource(plainText, html, text, htmlToText)
    let htmlValue = source.html
    let textValue = source.text
    // 签名与引用一样在组装 payload 时并入：编辑器里不塞不可编辑的块，
    // 开关与实际发出去的内容严格一致。签名只取 textSignature 并转义，见 ./signature.ts。
    const signed = appendSignature(htmlValue, textValue, signature, includeSignature)
    htmlValue = signed.html
    textValue = signed.text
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
  }, [accountId, html, text, subject, to, cc, bcc, attachments, seed.replyTo, seed.keywords, draftsMailboxId, fromAddress, includeQuote, quote.html, quote.text, includeSignature, signature, plainText])

  /** 自动保存：debounce 900ms；失败置 error 态，用户可手动重试 */
  // 定时器里必须调**最新**的 doSave：它的依赖里有正文/收件人等内容，
  // 直接闭包会一直用开窗那一帧的版本——自动保存写进去的是打开时的内容。
  const doSaveRef = useRef<((auto: boolean) => Promise<Id | null>) | null>(null)
  const scheduleSave = useCallback(() => {
    if (!open || !accountId) return
    dirtyRef.current = true
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      void doSaveRef.current?.(true)
    }, AUTOSAVE_MS)
  }, [open, accountId])

  /**
   * 写草稿 + 冲突自愈（自动保存与「发送前先更新草稿」共用同一条路）。
   *
   * 之前 mismatch 后 `stateRef.current` 永不清零：每次保存、每次发送都带同一个过期 token，
   * 用户只能关窗重开。这里一旦确认是 stateMismatch 就把 token 清空并**不带 ifInState 重试一次**
   * （服务端退化为后写入者胜出），并把 conflicted 透给调用方做可见提示。
   * 其它失败原因原样带回，绝不在这层吞掉。
   */
  const writeDraft = useCallback(async (accId: Id, draft: { createId?: string; updateId?: string; payload: DraftPayload }): Promise<DraftWriteResult> => {
    // 串行：实测草稿内容**改不动**（Email/set.update 只接受 keywords/mailboxIds），
    // 所以每一次保存都是「建一份新的 + 销毁旧的」。两次保存同时在飞时，两者都去销毁
    // 同一个旧 id：先到的建了 N1，后到的建了 N2 并发现旧 id 已经没了 —— 草稿箱里
    // 就多出一封没人认领的 N1。排队跑就没这个问题。
    const prev = writeChain.current
    let release: () => void = () => {}
    const mine = new Promise<void>((resolve) => { release = resolve })
    writeChain.current = mine
    await prev.catch(() => undefined)
    try {
      let conflicted = false
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = attempt === 0 ? stateRef.current : null
        try {
          const r = await saveDraft(accId, draft, token)
          stateRef.current = r.res.newState ?? null
          return { ok: true, res: r.res, emailId: r.emailId, conflicted, leftover: r.leftover }
        } catch (e) {
          const reason = e instanceof Error ? e.message : 'jmap/save-failed'
          if (!isStateMismatch(e)) return { ok: false, reason, conflicted }
          // 过期 token 留着就是永久卡死：下一次保存/发送还会带同一个值
          stateRef.current = null
          conflicted = true
          if (token) continue // 上一轮带了 token 才值得不带 token 再试一次
          return { ok: false, reason, conflicted }
        }
      }
      // 到不了这里（两轮都会 return）；留个兜底免得把「未知」当成成功
      return { ok: false, reason: 'jmap/save-failed', conflicted }
    } finally {
      release()
    }
  }, [])

  const doSave = useCallback(
    async (auto: boolean): Promise<Id | null> => {
      if (!accountId) return null
      const payload = buildPayload(false)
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
      const existing = draftIdRef.current
      // 首次创建用 create + 客户端创建 id；之后一律 update 同一个草稿
      const createId = existing ? undefined : `draft-${Date.now().toString(36)}`
      const r = await writeDraft(
        accountId,
        existing ? { updateId: existing, payload } : { createId: createId!, payload },
      )
      if (seq !== seqRef.current) return draftIdRef.current
      if (!r.ok) {
        setSaveState('error')
        setSaveError(r.conflicted ? t('mail.compose.stateConflictFailed') : t(reasonKey(r.reason), { reason: r.reason }))
        if (r.conflicted) toast.error(t('mail.compose.stateConflictFailed'))
        else if (!auto) toast.error(t('mail.compose.saveFailed'))
        return draftIdRef.current
      }
      if (r.conflicted) {
        // 冲突自愈也必须说清楚：不然「刚才覆盖别人了还是被别人覆盖了」永远无从判断
        toast.warning(t('mail.compose.stateConflict'))
        setSaveError(t('mail.compose.stateConflict'))
      }
      let newId: Id | null = existing
      if (!existing) {
        // 统一走 createdIdOf：既查 notCreated/缺 updated 键，也要求真能抠出 id。
        // 拿不到 id 就是**没有写入证据**，此时标成 saved，下一次保存会再 create 一封，
        // 草稿箱里就是 N 份重复草稿。
        const created = createdIdOf(r.res, createId!)
        if (!created.ok || !created.id) {
          stateRef.current = null
          setSaveState('error')
          setSaveError(t(reasonKey(created.reason ?? 'jmap/created-id-missing'), { reason: created.reason ?? '' }))
          toast.error(t('mail.compose.draftNotCreated'))
          return null
        }
        newId = created.id
      } else if (r.emailId && r.emailId !== existing) {
        // 保存走的是「建一份新的 + 销毁旧的」（实测内容改不动，见 draft.ts）。
        // 不 adopt 新 id，下一次保存就会去销毁一封已经不存在的草稿，
        // 而把这一版留成没人认领的孤儿草稿。
        newId = r.emailId
      }
      if (newId !== existing) {
        draftIdRef.current = newId
        onDraftChange?.(newId)
      }
      // 旧的那份没删掉 = 草稿箱里多出一封，这个必须说出来，不能悄悄留着
      if (r.leftover) toast.info(t('mail.compose.draftCopyLeft'))
      dirtyRef.current = false
      setSaveState('saved')
      return newId
    },
    [accountId, buildPayload, draftsMailboxId, onDraftChange, t, writeDraft],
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
      const uid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
      const placeholder: PendingAttachment = {
        uid,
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
          list.map((a) => (a.uid === uid && a.state === 'uploading' ? { ...ref, uid, state: 'done', fileName: file.name } : a)),
        )
      } catch {
        setAttachments((list) =>
          list.map((a) => (a.uid === uid && a.state === 'uploading' ? { ...a, state: 'error' } : a)),
        )
        // 不再自己 toast：请求没设 silent，框架已经把后端那句**具体原因**
        // （类型缺失 / 类型被禁 / 没有可信长度 / 空文件 / 超限）弹出来了。
        // 这里再补一条与原因无关的「上传失败」，等于同一件事两句话，还盖住了有用那句。
      }
      scheduleSave()
    }
    if (fileRef.current) fileRef.current.value = ''
  }

  doSaveRef.current = doSave

  /** 最小化前先落盘；存不上就不收，让用户看到错误而不是把内容藏起来。 */
  const minimize = async () => {
    // 与发送/关闭一样先取消待触发的自动保存，避免两次首存各建一份草稿。
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    if (dirtyRef.current) {
      await doSave(true)
      if (dirtyRef.current) return
    }
    onMinimizedChange?.(true)
  }

  const toggleBodyFormat = () => {
    // 切换时把当前一侧的内容带过去，另一侧重新生成，避免把旧内容发出去。
    // 切回富文本时清掉纯文本副本：之后编辑 HTML，payload 会重新从 HTML 推导 text，
    // 不会把切换前那版纯文本当成另一份内容一起发出去。
    if (plainText) {
      setHtml(textToHtml(text))
      setText('')
    } else {
      // HTML 是富文本模式的权威内容；只有它为真空时才保留已有的纯文本（例如纯文本草稿）。
      setText(htmlToText(html) || text)
    }
    setPlainText((v) => !v)
    scheduleSave()
  }

  /** 把当前内容写进草稿箱；定时发送与立即发送共用这一条，避免两个版本漂移。 */
  const persistDraft = async (
    payload: DraftPayload,
  ): Promise<{ ok: true; id: Id } | { ok: false; reason: string; conflicted?: boolean }> => {
    if (!accountId) return { ok: false, reason: 'mail/no-account' }
    const existing = draftIdRef.current
    if (existing) {
      const pushed = await writeDraft(accountId, { updateId: existing, payload })
      if (!pushed.ok) return { ok: false, reason: pushed.reason, conflicted: pushed.conflicted }
      const id = pushed.emailId ?? existing
      draftIdRef.current = id
      if (pushed.leftover) toast.info(t('mail.compose.draftCopyLeft'))
      return { ok: true, id }
    }
    const createId = `send-${Date.now().toString(36)}`
    const created = await writeDraft(accountId, { createId, payload })
    if (!created.ok) return { ok: false, reason: created.reason }
    const made = createdIdOf(created.res, createId)
    if (!made.ok || !made.id) return { ok: false, reason: made.reason ?? 'jmap/created-id-missing' }
    draftIdRef.current = made.id
    return { ok: true, id: made.id }
  }

  const scheduleSend = async () => {
    if (!accountId) return
    if (!to.length && !cc.length && !bcc.length) {
      toast.error(t('mail.compose.needRecipient'))
      return
    }
    const uploading = attachments.filter((a) => a.state === 'uploading').length
    if (uploading > 0) {
      toast.error(t('mail.compose.attachUploading', { n: uploading }))
      return
    }
    const failedAtt = attachments.filter((a) => a.state === 'error').length
    if (failedAtt > 0) {
      toast.error(t('mail.compose.attachFailed', { n: failedAtt }))
      return
    }
    if (!identityId) {
      toast.error(t('mail.compose.noIdentity'))
      return
    }
    if (!draftsMailboxId) {
      toast.error(t('mail.compose.noDraftsMailbox'))
      return
    }
    const at = new Date(scheduleAt)
    if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 30_000) {
      toast.error(t('mail.compose.scheduleInvalid'))
      return
    }
    const payload = buildPayload(true)
    if (!payload) return
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    setSending(true)
    try {
      const saved = await persistDraft(payload)
      if (!saved.ok) {
        toast.error(
          saved.conflicted
            ? t('mail.compose.stateConflictFailed')
            : t('mail.compose.sendFailedReason', { reason: t(reasonKey(saved.reason), { reason: saved.reason }) }),
        )
        setSending(false)
        return
      }
      dirtyRef.current = false
      await createScheduledSend({
        accountId,
        draftEmailId: saved.id,
        identityId,
        sentMailboxId: sentMailboxId ?? null,
        subject,
        sendAt: at.toISOString(),
      })
      onSettled?.()
      setScheduleOpen(false)
      setSending(false)
      onOpenChange(false)
      toast.success(
        t('mail.compose.scheduled', {
          at: new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(at),
        }),
      )
    } catch {
      setSending(false)
      toast.error(t('mail.compose.scheduleFailed'))
    }
  }

  /** 倒计时结束后的真正提交；草稿已经在倒计时开始前落盘 */
  const commitSend = async (accId: Id, submitId: Id, idId: Id) => {
    pendingSendRef.current = null
    try {
      const sent = await sendFromDraft(accId, { draftEmailId: submitId }, idId, sentMailboxId ?? null)
      dirtyRef.current = false
      if (!sent.movedToSent) toast.warning(t('mail.compose.sentButDraftStays'))
      else toast.success(t('mail.compose.sent'))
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
      onSettled?.()
      onOpenChange(false)
    } catch (e) {
      const reason = e instanceof Error ? e.message : ''
      if (isStateMismatch(e)) {
        stateRef.current = null
        toast.error(t('mail.compose.stateConflictFailed'))
      } else {
        toast.error(reason ? t('mail.compose.sendFailedReason', { reason: t(reasonKey(reason), { reason }) }) : t('mail.compose.sendFailed'))
      }
    } finally {
      setSending(false)
    }
  }

  const undoSend = () => {
    if (pendingSendRef.current) {
      window.clearTimeout(pendingSendRef.current)
      pendingSendRef.current = null
    }
    setSending(false)
    onSettled?.()
    toast.info(t('mail.compose.sendUndone'))
  }

  const onSend = async () => {
    if (!accountId) return
    if (!to.length && !cc.length && !bcc.length) {
      toast.error(t('mail.compose.needRecipient'))
      return
    }
    // 附件还在传 / 传失败了就先别发：buildPayload 只带 state==='done' 的附件，
    // 现在发出去等于**静默丢附件**——收件人看不到，发件人以为发了。
    const uploading = attachments.filter((a) => a.state === 'uploading').length
    if (uploading > 0) {
      toast.error(t('mail.compose.attachUploading', { n: uploading }))
      return
    }
    const failedAtt = attachments.filter((a) => a.state === 'error').length
    if (failedAtt > 0) {
      toast.error(t('mail.compose.attachFailed', { n: failedAtt }))
      return
    }
    if (!identityId) {
      toast.error(t('mail.compose.noIdentity'))
      return
    }
    // “见附件”却没有附件是最高频的发送事故；提醒一次，最终仍由用户决定。
    const readyAttachments = attachments.filter((a) => a.state === 'done').length
    if (readyAttachments === 0) {
      const bodyText = plainText ? text : text || htmlToText(html)
      // 回复只看正文；新邮件/转发看剥前缀的主题，转发还要看引用正文。
      const isReply = !!seed.replyTo?.messageId
      const quoteForCheck =
        seed.replyTo && !isReply && includeQuote ? quote.text || htmlToText(quote.html) : ''
      if (shouldWarnMissingAttachment({ subject, body: bodyText, isReply, quote: quoteForCheck })) {
        const proceed = await confirm({
          title: t('mail.compose.forgotAttachmentTitle'),
          description: t('mail.compose.forgotAttachmentBody'),
          confirmText: t('mail.compose.sendAnyway'),
        })
        if (!proceed) return
      }
    }
    const payload = buildPayload(true)
    if (!payload) return
    // 发出去之前把待触发的自动保存取消：否则 900ms 的定时器会在「已发送」之后又把
    // 这封草稿 create/update 回草稿箱，用户看到的是一封不该存在的重复草稿。
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    const accId = accountId
    const idId = identityId
    setSending(true)
    try {
      // 撤销发送的前提是内容已经安全落盘：先写草稿，再开始 5 秒倒计时。
      const saved = await persistDraft(payload)
      if (!saved.ok) {
        toast.error(
          saved.conflicted
            ? t('mail.compose.stateConflictFailed')
            : t('mail.compose.sendFailedReason', { reason: t(reasonKey(saved.reason), { reason: saved.reason }) }),
        )
        setSaveState('error')
        setSaveError(saved.conflicted ? t('mail.compose.stateConflictFailed') : t(reasonKey(saved.reason), { reason: saved.reason }))
        setSending(false)
        return
      }
      const submitId = saved.id
      dirtyRef.current = false
      onSettled?.()
      pendingSendRef.current = window.setTimeout(() => {
        void commitSend(accId, submitId, idId)
      }, UNDO_SEND_MS)
      toast(t('mail.compose.sendingIn', { seconds: Math.round(UNDO_SEND_MS / 1000) }), {
        duration: UNDO_SEND_MS,
        action: { label: t('mail.compose.undoSend'), onClick: undoSend },
      })
    } catch (e) {
      // 原因优先：框架的 ApiError extends Error，机器可读原因就在 .message 上。
      setSending(false)
      const reason = e instanceof Error ? e.message : ''
      toast.error(reason ? t('mail.compose.sendFailedReason', { reason: t(reasonKey(reason), { reason }) }) : t('mail.compose.sendFailed'))
    }
  }

  const onClose = (next: boolean) => {
    // 倒计时期间不关窗：内容已落盘但还没提交，关闭会让用户以为已经发出。
    if (pendingSendRef.current) {
      toast.info(t('mail.compose.undoHint'))
      return
    }
    if (next) {
      onOpenChange(true)
      return
    }
    // 只看"有没有未保存的改动"。saveState==='saved' 不能作为放行条件：
    // 保存完成后再输入，dirty 已置位而 saveState 还没翻，直接关窗就丢这段编辑。
    if (!dirtyRef.current) {
      onOpenChange(false)
      return
    }
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    // 关窗前真的把最后一版存进草稿箱；**存不上就别悄悄关**——原来的写法是
    // `void doSave(true)` 之后立刻关窗，保存失败（网络/上游）时用户的内容连提示都没有就没了。
    void (async () => {
      const id = await doSave(true)
      // doSave 在“已有草稿但本次保存失败”时会返回旧 id；只有内容真的不再脏才算存上了。
      if (id && !dirtyRef.current) {
        onOpenChange(false)
        return
      }
      const ok = await confirm({
        title: t('mail.compose.closeUnsavedTitle'),
        description: t('mail.compose.closeUnsavedBody'),
        confirmText: t('mail.compose.closeUnsavedConfirm'),
        destructive: true,
      })
      if (ok) onOpenChange(false)
    })()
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

  const footerNode = scheduleOpen ? (
    <div className="flex w-full flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('mail.compose.scheduleAt')}</span>
        <Input
          type="datetime-local"
          className="w-auto"
          value={scheduleAt}
          min={localDateTimeInput(new Date(Date.now() + 60_000))}
          onChange={(e) => setScheduleAt(e.target.value)}
          disabled={sending}
          aria-label={t('mail.compose.scheduleAt')}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className="h-11 md:h-9" onClick={() => setScheduleOpen(false)} disabled={sending}>
          {t('common.cancel')}
        </Button>
        <Button type="button" className="h-11 md:h-9" onClick={() => void scheduleSend()} disabled={sending || !scheduleAt}>
          {sending ? <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden="true" /> : <Clock className="me-1 h-4 w-4" aria-hidden="true" />}
          {t('mail.compose.scheduleConfirm')}
        </Button>
      </div>
    </div>
  ) : (
    <div className="flex w-full flex-wrap items-center gap-2">
      {saveBadge}
      <div className="ms-auto flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          className="h-11 md:h-9"
          onClick={() => void minimize()}
          disabled={!accountId || sending || saveState === 'saving'}
        >
          <Minimize2 className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.compose.minimize')}
        </Button>
        <Button type="button" variant="outline" className="h-11 md:h-9" onClick={() => void doSave(false)} disabled={!accountId || sending}>
          {t('mail.compose.saveDraft')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11 md:h-9"
          onClick={() => setScheduleOpen(true)}
          disabled={!accountId || sending || saveState === 'saving'}
        >
          <Clock className="me-1 h-4 w-4" aria-hidden="true" />
          {t('mail.compose.schedule')}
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
  )

  return (
    <>
    <ResponsiveDialog
      open={open && !minimized}
      onOpenChange={onClose}
      title={draftIdRef.current ? t('mail.compose.titleDraft') : t('mail.compose.title')}
      size="xl"
      footer={footerNode}
    >
      <div
        ref={formRef}
        onDragOver={(e) => {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
        }}
        onDrop={(e) => {
          e.preventDefault()
          void onPickFiles(e.dataTransfer.files)
        }}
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

        {signature ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/20 px-3 py-2 text-xs">
            <PenLine className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="text-muted-foreground">{t('mail.compose.signatureAttached')}</span>
            <span className="min-w-0 max-w-full flex-1 truncate text-foreground">{signature.text.replace(/\n+/g, ' · ')}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-xs"
              aria-pressed={includeSignature}
              onClick={() => {
                setSignatureChoice(!includeSignature)
                scheduleSave()
              }}
            >
              {includeSignature ? (
                <X className="me-1 h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Plus className="me-1 h-3.5 w-3.5" aria-hidden="true" />
              )}
              {includeSignature ? t('mail.compose.removeSignature') : t('mail.compose.addSignatureBack')}
            </Button>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('mail.field.body')}</span>
            <div role="group" aria-label={t('mail.compose.bodyFormat')} className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 px-2 text-xs"
                aria-pressed={!plainText}
                onClick={() => {
                  if (plainText) toggleBodyFormat()
                }}
              >
                {t('mail.compose.richText')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 px-2 text-xs"
                aria-pressed={plainText}
                onClick={() => {
                  if (!plainText) toggleBodyFormat()
                }}
              >
                {t('mail.compose.plainText')}
              </Button>
            </div>
          </div>
          {plainText ? (
            <Textarea
              className="min-h-56"
              value={text}
              onChange={(e) => {
                setText(e.target.value)
                scheduleSave()
              }}
              placeholder={t('mail.compose.bodyPlaceholder')}
              aria-label={t('mail.compose.plainText')}
            />
          ) : (
            <RichTextEditor
              className="min-h-56"
              value={html}
              onChange={(v) => {
                setHtml(v)
                scheduleSave()
              }}
              placeholder={t('mail.compose.bodyPlaceholder')}
            />
          )}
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
            <span className="hidden text-xs text-muted-foreground md:inline">{t('mail.compose.dropFiles')}</span>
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
      </div>
    </ResponsiveDialog>
    {minimized ? (
      <div
        role="region"
        aria-label={t('mail.compose.minimized')}
        className="fixed bottom-3 end-3 z-50 flex max-w-[min(92vw,420px)] items-center gap-2 rounded-xl border border-border bg-card p-2 shadow-lg"
      >
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {subject.trim() || t('mail.compose.title')}
        </span>
        {saveState === 'error' ? <span className="shrink-0 text-xs text-destructive">{t('mail.compose.saveFailed')}</span> : null}
        <Button type="button" variant="outline" size="sm" className="h-11 md:h-9" onClick={() => onMinimizedChange?.(false)} autoFocus>
          {t('mail.compose.expand')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-11 w-11 md:h-9 md:w-9"
          aria-label={t('mail.compose.close')}
          onClick={() => onClose(false)}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    ) : null}
    </>
  )
}

export default Composer
