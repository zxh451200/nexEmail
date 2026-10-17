/**
 * 线程的单层折叠条：一期只做「最新一封展开、其余计数折叠」，点开列出旧邮件。
 * 不是树形缩进 —— JMAP 没定义线程树，单层折叠在手机上也不会挤成一团。
 */
import { useState } from 'react'
import { ChevronDown, ChevronUp, Mail } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/framework/ui/button'
import { cn } from '@/lib/utils'
import { addressesText, displayNameOf, formatReceivedAt, isUnread, type Email, type Id } from './api'

export interface ThreadCollapseProps {
  /** 被折叠的旧邮件（已 Email/get 过；为空表示还没取，需要 onExpand 去取） */
  emails: Email[]
  count: number
  onSelect?: (id: Id) => void
  /** 展开时若还没加载过内容，由父组件去取 */
  onExpand?: () => void
  className?: string
}

export function ThreadCollapse({ emails, count, onSelect, onExpand, className }: ThreadCollapseProps) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)

  if (count <= 0) return null

  return (
    <div className={cn('card-edge overflow-hidden rounded-xl border border-border bg-muted/40', className)}>
      <Button
        type="button"
        variant="ghost"
        className="h-11 w-full justify-start rounded-none px-3 text-sm transition-colors motion-reduce:transition-none md:h-10"
        aria-expanded={open}
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next && emails.length === 0) onExpand?.()
        }}
      >
        {open ? (
          <ChevronUp className="me-2 h-4 w-4 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronDown className="me-2 h-4 w-4 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">
          {t('mail.thread.collapsed', { count })}
        </span>
      </Button>

      {open ? (
        <ul className="flex flex-col gap-1 px-2 pb-2 animate-in fade-in slide-in-from-top-1 duration-200 motion-reduce:animate-none">
          {emails.length === 0 ? (
            <li className="px-2 py-3 text-xs text-muted-foreground">{t('mail.thread.loading')}</li>
          ) : null}
          {emails.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                onClick={() => onSelect?.(e.id)}
                className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 py-2 text-start text-sm transition-colors hover:bg-background motion-reduce:transition-none"
              >
                <Mail className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className={cn('block truncate', isUnread(e) ? 'font-medium text-foreground' : 'text-muted-foreground')}>
                    {displayNameOf(e.from?.[0], t('mail.list.unknownSender'))}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {e.subject || t('mail.list.noSubject')} · {addressesText(e.to)}
                  </span>
                </span>
                {isUnread(e) ? <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-info" /> : null}
                <span className="num shrink-0 text-xs text-muted-foreground">{formatReceivedAt(e.receivedAt, i18n.language)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export default ThreadCollapse
