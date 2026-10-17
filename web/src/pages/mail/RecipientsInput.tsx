/**
 * token 式多收件人输入（ chips 形式）。
 * 补全查 NexAdmin 后台用户（GET /users?keyword=），内部自用，不实现 JMAP Contacts。
 * 自己实现而不用 RemoteSelect：RemoteSelect 是「选一个/多个已有记录」的下拉，
 * 收件人需要「允许手输任意地址 + 键盘回车成 chips + 逗号/空格分隔粘贴多个」，语义不一样。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { searchDirectoryUsers, type DirectoryUser, type EmailAddress } from './api'

export interface RecipientsInputProps {
  value: EmailAddress[]
  onChange: (value: EmailAddress[]) => void
  label: string
  placeholder?: string
  id?: string
  disabled?: boolean
  className?: string
}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/

/** 'A <a@x.com>, b@x.com' → [{name,email}] */
export function parseRecipients(raw: string): EmailAddress[] {
  const out: EmailAddress[] = []
  for (const piece of raw.split(/[,;\s]+/)) {
    const chunk = piece.trim()
    if (!chunk) continue
    const m = /^(.*)<([^<>]+)>$/.exec(chunk)
    if (m) {
      const email = m[2].trim()
      if (EMAIL_RE.test(email)) out.push({ name: m[1].trim().replace(/^"|"$/g, '') || undefined, email })
      continue
    }
    if (EMAIL_RE.test(chunk)) out.push({ email: chunk })
  }
  return out
}

export function sameAddr(a: EmailAddress, b: EmailAddress): boolean {
  return (a.email ?? '').toLowerCase() === (b.email ?? '').toLowerCase()
}

interface Suggestion {
  value: EmailAddress
  label: string
}

export function RecipientsInput({ value, onChange, label, placeholder, id, disabled, className }: RecipientsInputProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [pendingUsers, setPendingUsers] = useState<DirectoryUser[]>([])
  const [loading, setLoading] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const reqSeq = useRef(0)

  // 输入节流：只在 keyword 变化后发一次请求，且丢弃过期响应
  useEffect(() => {
    const kw = draft.trim()
    if (!open || kw.length < 2) {
      setPendingUsers([])
      return
    }
    const seq = ++reqSeq.current
    setLoading(true)
    const timer = window.setTimeout(() => {
      searchDirectoryUsers(kw)
        .then((page) => {
          if (seq === reqSeq.current) setPendingUsers(page?.list ?? [])
        })
        .catch(() => {
          if (seq === reqSeq.current) setPendingUsers([])
        })
        .finally(() => {
          if (seq === reqSeq.current) setLoading(false)
        })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [draft, open])

  const suggestions = useMemo<Suggestion[]>(() => {
    const kw = draft.trim().toLowerCase()
    const seen = new Set(value.map((v) => (v.email ?? '').toLowerCase()))
    const out: Suggestion[] = []
    for (const u of pendingUsers) {
      const email = (u.email ?? '').trim()
      if (!email || seen.has(email.toLowerCase())) continue
      if (kw && !email.toLowerCase().includes(kw) && !(u.nickname ?? '').toLowerCase().includes(kw)) continue
      out.push({ value: { name: u.nickname || u.username || undefined, email }, label: u.nickname ? `${u.nickname} <${email}>` : email })
      seen.add(email.toLowerCase())
    }
    return out.slice(0, 8)
  }, [pendingUsers, value, draft])

  useEffect(() => setActive(0), [suggestions.length])

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [])

  const addMany = (list: EmailAddress[]) => {
    if (list.length === 0) return
    const next = value.slice()
    for (const item of list) if (!next.some((v) => sameAddr(v, item))) next.push(item)
    onChange(next)
    setDraft('')
  }

  const removeAt = (index: number) => onChange(value.filter((_, i) => i !== index))

  const commitDraft = () => {
    const parsed = parseRecipients(draft)
    if (parsed.length > 0) addMany(parsed)
    else if (draft.trim()) addMany([{ email: draft.trim() }])
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (open && suggestions[active]) {
        e.preventDefault()
        addMany([suggestions[active].value])
        return
      }
      e.preventDefault()
      commitDraft()
      return
    }
    if (e.key === ',' || e.key === ';') {
      e.preventDefault()
      commitDraft()
      return
    }
    if (e.key === 'Backspace' && !draft && value.length > 0) {
      e.preventDefault()
      removeAt(value.length - 1)
      return
    }
    if (e.key === 'ArrowDown' && suggestions.length) {
      e.preventDefault()
      setOpen(true)
      setActive((a) => (a + 1) % suggestions.length)
      return
    }
    if (e.key === 'ArrowUp' && suggestions.length) {
      e.preventDefault()
      setActive((a) => (a - 1 + suggestions.length) % suggestions.length)
      return
    }
    if (e.key === 'Escape') setOpen(false)
  }

  // 粘贴一串逗号分隔地址时直接成 chips
  const onPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text')
    if (!text) return
    const parsed = parseRecipients(text)
    if (parsed.length > 1 || (parsed.length === 1 && parsed[0].email !== text.trim())) {
      e.preventDefault()
      addMany(parsed)
    }
  }

  return (
    <div ref={boxRef} className={cn('relative', className)}>
      <div
        role="group"
        aria-label={label}
        className={cn(
          'flex min-h-11 flex-wrap items-center gap-1.5 rounded-xl border border-input bg-background px-2 py-1.5 transition-colors',
          'hover:border-primary/40 focus-within:ring-2 focus-within:ring-ring motion-reduce:transition-none',
          disabled && 'opacity-60',
        )}
        onClick={() => inputRef.current?.focus()}
      >
        {value.map((addr, i) => (
          <span
            key={`${addr.email}-${i}`}
            className="inline-flex h-8 max-w-full animate-in fade-in zoom-in-95 duration-150 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 text-xs text-foreground motion-reduce:animate-none"
          >
            <span className="num truncate">{addr.name ? `${addr.name} <${addr.email}>` : addr.email}</span>
            <button
              type="button"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground motion-reduce:transition-none"
              aria-label={t('mail.compose.removeRecipient')}
              onClick={(e) => {
                e.stopPropagation()
                removeAt(i)
              }}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          id={id}
          className="min-h-9 min-w-32 flex-1 bg-transparent text-sm outline-none"
          value={draft}
          disabled={disabled}
          aria-label={label}
          aria-expanded={open && suggestions.length > 0}
          aria-autocomplete="list"
          autoComplete="off"
          placeholder={value.length === 0 ? placeholder : ''}
          onChange={(e) => {
            setDraft(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => {
            // 失焦时把残留文本落成 chip，避免用户以为已经填好了
            if (draft.trim()) commitDraft()
          }}
        />
      </div>

      {open && (draft.trim().length >= 2 || suggestions.length > 0) ? (
        <ul
          role="listbox"
          aria-label={label}
          className="card-edge absolute inset-x-0 top-full z-20 mt-1 max-h-60 animate-in fade-in slide-in-from-top-1 duration-150 overflow-y-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg motion-reduce:animate-none"
        >
          {loading && suggestions.length === 0 ? (
            <li className="px-3 py-2 text-xs text-muted-foreground">{t('mail.compose.searching')}</li>
          ) : null}
          {suggestions.map((s, i) => (
            <li key={s.value.email}>
              <button
                type="button"
                role="option"
                aria-selected={i === active}
                className={cn(
                  'flex h-11 w-full flex-col items-start justify-center rounded-lg px-3 text-start text-sm transition-colors hover:bg-muted motion-reduce:transition-none md:h-9',
                  i === active && 'bg-primary/10 text-primary',
                )}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  addMany([s.value])
                }}
              >
                <span className="truncate">{s.label}</span>
              </button>
            </li>
          ))}
          {suggestions.length === 0 && !loading && draft.trim() ? (
            <li className="px-3 py-2 text-xs text-muted-foreground">{t('mail.compose.useRawAddress')}</li>
          ) : null}
        </ul>
      ) : null}
    </div>
  )
}

export default RecipientsInput
