import { useMemo, useState } from 'react'
import { Check, Copy, Info } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { FormSection } from '@/framework/components/FormLayout'
import { Button } from '@/framework/ui/button'
import { displayNameOf, useJmapSession, useMailAccounts } from './api'

interface Endpoint {
  label: string
  host: string
  port: string
  security: string
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation()
  const [done, setDone] = useState(false)
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setDone(true)
      window.setTimeout(() => setDone(false), 1500)
    } catch {
      setDone(false)
    }
  }
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-2 border-b border-border py-2 last:border-b-0">
      <span className="min-w-28 shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="num min-w-0 flex-1 break-all rounded-lg bg-muted px-2 py-1 text-sm text-foreground">{value}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-9 shrink-0 transition-colors motion-reduce:transition-none"
        onClick={() => void onCopy()}
        aria-label={t('mail.setup.copy')}
      >
        {done ? <Check className="me-1 h-4 w-4 text-success" aria-hidden="true" /> : <Copy className="me-1 h-4 w-4" aria-hidden="true" />}
        {done ? t('mail.setup.copied') : t('mail.setup.copy')}
      </Button>
    </div>
  )
}

/**
 * 第三方邮件客户端配置指引。
 * 说明：代理契约里没有暴露 IMAP/SMTP 主机名（session 只有 JMAP 相关的 url 模板），
 * 所以主机名默认取当前站点域名，并在页面上明确标注「以管理员公告为准」，
 * 端口与 TLS 方式是固定事实（IMAP 993 / SMTPS 465 / STARTTLS 587）。
 */
export default function ClientSetupPage() {
  const { t } = useTranslation()
  const accounts = useMailAccounts()
  const session = useJmapSession()

  const email = accounts.data?.[0]?.email ?? session.data?.username ?? ''
  const accountName = accounts.data?.[0]?.displayName ?? ''
  const host = useMemo(() => {
    const fromSession = (session.data as unknown as { imapHost?: string; smtpHost?: string } | undefined)?.imapHost
    if (fromSession) return fromSession
    return typeof window === 'undefined' ? 'mail.example.com' : window.location.hostname
  }, [session.data])

  const endpoints: Endpoint[] = [
    { label: 'IMAP', host, port: '993', security: t('mail.setup.tlsImplicit') },
    { label: 'SMTP', host, port: '465', security: t('mail.setup.tlsImplicit') },
    { label: 'SMTP', host, port: '587', security: t('mail.setup.tlsStart') },
  ]

  const sectionCls = 'card-edge gap-3 rounded-xl border border-border bg-card p-3 md:p-4'

  return (
    <PageContainer>
      <PageHeader title={t('mail.setup.menu')} description={t('mail.setup.description')} />

      <FormSection title={t('mail.setup.account')} className={sectionCls}>
        <div className="flex flex-col gap-1">
          {email ? (
            <CopyRow label={t('mail.setup.email')} value={email} />
          ) : (
            <p className="text-sm text-muted-foreground">{t('mail.setup.noAccount')}</p>
          )}
          {accountName ? <CopyRow label={t('mail.setup.displayName')} value={accountName} /> : null}
          <CopyRow label={t('mail.setup.username')} value={session.data?.username ?? email} />
        </div>
      </FormSection>

      <FormSection title={t('mail.setup.endpoints')} className={sectionCls}>
        <div className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t('mail.setup.hostNotice')}</span>
        </div>
        <ul className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {endpoints.map((e) => (
            <li
              key={`${e.label}-${e.port}`}
              className="tech-grid rounded-xl border border-border bg-background/60 p-3 transition-colors hover:border-primary/40 motion-reduce:transition-none"
            >
              <p className="text-gradient text-sm font-semibold">{e.label}</p>
              <p className="num mt-1 break-all text-xs text-muted-foreground">
                {e.host}:{e.port}
              </p>
              <p className="mt-2 text-xs text-foreground">{e.security}</p>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-1">
          <CopyRow label={t('mail.setup.imapHost')} value={`imaps://${host}:993`} />
          <CopyRow label={t('mail.setup.smtpHost')} value={`smtps://${host}:465`} />
          <CopyRow label={t('mail.setup.smtpAlt')} value={`smtp://${host}:587?starttls=required`} />
        </div>
      </FormSection>

      <FormSection title={t('mail.setup.password')} className={sectionCls}>
        <div className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t('mail.setup.singleCredentialNotice')}</span>
        </div>
        <div className="flex flex-col gap-2 text-sm text-muted-foreground">
          <p>{t('mail.setup.passwordStep1')}</p>
          <p>{t('mail.setup.passwordStep2')}</p>
          <p>{t('mail.setup.passwordStep3')}</p>
          <p className="text-xs text-muted-foreground">
            {t('mail.setup.loggedAs')}:{' '}
            <span className="num rounded-lg bg-muted px-2 py-0.5 text-foreground">{displayNameOf({ email }, email)}</span>
          </p>
        </div>
      </FormSection>

      <FormSection title={t('mail.setup.faq')} className={sectionCls}>
        <div className="flex flex-col gap-3 text-sm text-muted-foreground">
          <div>
            <p className="font-medium text-foreground">{t('mail.setup.q1')}</p>
            <p className="mt-1">{t('mail.setup.a1')}</p>
          </div>
          <div>
            <p className="font-medium text-foreground">{t('mail.setup.q2')}</p>
            <p className="mt-1">{t('mail.setup.a2')}</p>
          </div>
          <div>
            <p className="font-medium text-foreground">{t('mail.setup.q3')}</p>
            <p className="mt-1">{t('mail.setup.a3')}</p>
          </div>
        </div>
      </FormSection>
    </PageContainer>
  )
}
