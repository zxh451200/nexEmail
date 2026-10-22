import { useMemo, useState } from 'react'
import { Check, Copy, Info } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { FormSection } from '@/framework/components/FormLayout'
import { Button } from '@/framework/ui/button'
import { chooseMailAccount, displayNameOf, storedAccountId, useJmapSession, useMailAccounts } from './api'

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
 * 说明：代理会把邮件服务的主机名作为 imapHost/smtpHost 附在 GET /mail/session 上
 * （取自部署时配置的 NEXADMIN_MAIL_URL），所以这一页显示的是**邮件服务器**而不是后台站点；
 * 端口与 TLS 方式是固定事实（IMAP 993 / SMTPS 465 / STARTTLS 587）。
 */
export default function ClientSetupPage() {
  const { t } = useTranslation()
  const accounts = useMailAccounts()
  const usable = useMemo(() => chooseMailAccount(accounts.data, storedAccountId()), [accounts.data])
  const session = useJmapSession(usable?.stalwartAccountId, !!usable)
  const email = usable?.email ?? session.data?.username ?? ''
  const accountName = usable?.displayName ?? ''
  // 主机名只能用代理给出的邮件服务主机（GET /mail/session 的 imapHost/smtpHost，
  // 由部署时配置的 NEXADMIN_MAIL_URL 得出）。**拿不到就不显示**：
  // 退到当前站点域名等于把"管理后台的主机"当成邮件服务器，用户照着配必然连错，
  // 而且是那种"看起来填对了但登不上"的错。宁可不给，也不给错。
  const host = session.data?.imapHost ?? ''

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
        {host ? (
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
        ) : (
          <p role="alert" className="text-sm text-destructive">
            {t('mail.setup.hostMissing')}
          </p>
        )}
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
