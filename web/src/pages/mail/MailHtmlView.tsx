/**
 * 邮件 HTML 安全渲染。
 *
 * 防线（缺一不可）：
 * 1. `sanitizeMailHtml` 白名单清洗（见 ./mailHtml.ts）：丢脚本类标签、剥 javascript: 链接、style 只留排版受限值。
 * 2. 渲染进 `<iframe sandbox="allow-popups" srcdoc=...>`：**绝不给** allow-scripts / allow-same-origin。
 *    没有 allow-same-origin 时 iframe 是独立源，父页面拿不到它的 document，它也拿不到本站会话；
 *    代价是不能自适应高度，所以这里用固定高度 + 内部滚动。
 * 3. 远程图片默认不加载，按「发件人白名单」或用户显式「显示图片」放行，并强制 referrerpolicy=no-referrer。
 * 4. 纯文本正文走 text/plain 分支：React 文本节点渲染，保留换行、不做任何 HTML 解释。
 */
import { useEffect, useMemo, useState } from 'react'
import { ImageIcon, ShieldAlert, Undo2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/framework/ui/button'
import { cn } from '@/lib/utils'
import type { Id } from './api'
import { allowSender, buildMailDoc, isSenderAllowed, revokeSender, sanitizeMailHtml } from './mailHtml'

export interface MailHtmlViewProps {
  /** text/html 正文（未清洗的原始内容） */
  html?: string | null
  /** text/plain 正文：没有 html 时用它 */
  text?: string | null
  /** 发件人地址：图片白名单按它判定 */
  senderEmail?: Id | null
  /** cid: 内联图片 → 本站 blob 代理地址；不传则内联图也不加载 */
  resolveCid?: (cid: string) => string | null
  /** iframe 的无障碍标题，一般传主题 */
  title?: string
  className?: string
  /** 阅读区高度：手机矮一点，桌面高一点 */
  heightClass?: string
}

export function MailHtmlView({
  html,
  text,
  senderEmail,
  resolveCid,
  title,
  className,
  heightClass = 'h-[52dvh] md:h-[58dvh]',
}: MailHtmlViewProps) {
  const { t } = useTranslation()
  const allowed = useMemo(() => isSenderAllowed(senderEmail), [senderEmail])
  const [forceShow, setForceShow] = useState(false)

  // 切换邮件时必须收回「显示图片」的一次性授权
  useEffect(() => setForceShow(false), [senderEmail, html])

  const loadRemote = allowed || forceShow

  const sanitized = useMemo(
    () => sanitizeMailHtml(html ?? '', { loadRemoteImages: loadRemote, resolveCid }),
    [html, loadRemote, resolveCid],
  )

  const doc = useMemo(() => buildMailDoc(sanitized.html), [sanitized.html])

  // 正文只有纯文本：不解释 HTML，保留换行
  if (!html) {
    return (
      <div
        className={cn(
          'rounded-xl border border-border bg-card p-3 text-sm leading-relaxed text-card-foreground md:p-4',
          className,
        )}
      >
        <div className="whitespace-pre-wrap break-words">{text || t('mail.reader.emptyBody')}</div>
      </div>
    )
  }

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      {sanitized.blockedRemote > 0 && !loadRemote ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
          <ImageIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {t('mail.reader.imagesBlocked', { count: sanitized.blockedRemote })}
          </span>
          <Button type="button" size="sm" variant="outline" onClick={() => setForceShow(true)}>
            {t('mail.reader.showImages')}
          </Button>
          {senderEmail ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                allowSender(senderEmail, false)
                setForceShow(true)
              }}
            >
              {t('mail.reader.alwaysAllowSender')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {loadRemote ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {allowed ? t('mail.reader.imagesAllowedBySender') : t('mail.reader.imagesAllowedOnce')}
          </span>
          {allowed ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                revokeSender(senderEmail)
                setForceShow(false)
              }}
            >
              <Undo2 className="me-1 h-3.5 w-3.5" aria-hidden="true" />
              {t('mail.reader.revokeSender')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <iframe
        title={title || t('mail.reader.htmlTitle')}
        // 只有 allow-popups：脚本与同源权限一律不给
        sandbox="allow-popups"
        referrerPolicy="no-referrer"
        srcDoc={doc}
        className={cn(
          'w-full rounded-xl border border-border bg-background',
          heightClass,
        )}
      />
    </div>
  )
}

export default MailHtmlView
