/**
 * 开发期自检页（路由 hidden，不进菜单）：`/mail/selfcheck`
 * 用来在真实浏览器里点亮 mailhtml.checks.ts 的清洗用例（DOMPurify + DOMParser 必须有 DOM，
 * node --test 环境跑不了），并展示 iframe 渲染效果。
 */
import { useEffect, useState } from 'react'
import { CheckCircle2, XCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { EmptyState } from '@/framework/components/EmptyState'
import { Button } from '@/framework/ui/button'
import { cn } from '@/lib/utils'
import { MailHtmlView } from './MailHtmlView'
import { runMailHtmlChecks } from './mailhtml.checks'

const SAMPLE = [
  '<h3>周报</h3><p>见附件，<a href="https://example.com/doc">文档</a>。</p>',
  '<p><img src="https://track.example/open.png" alt="追踪像素"></p>',
  '<script>alert(1)</script>',
  '<img src=x onerror="alert(2)">',
  '<a href="javascript:alert(3)">点我</a>',
  '<iframe src="https://evil.example"></iframe>',
  '<div style="background:url(javascript:alert(4));color:red">带样式的段落</div>',
].join('')

export default function MailSelfCheck() {
  const { t } = useTranslation()
  const [nonce, setNonce] = useState(0)
  const [results, setResults] = useState<ReturnType<typeof runMailHtmlChecks>>([])

  useEffect(() => {
    setResults(runMailHtmlChecks())
  }, [nonce])
  const passed = results.filter((r) => r.passed).length

  return (
    <PageContainer>
      <PageHeader
        title={t('mail.selfcheck.title')}
        description={t('mail.selfcheck.description')}
        actions={
          <Button variant="outline" onClick={() => setNonce((n) => n + 1)}>
            {t('mail.selfcheck.rerun')}
          </Button>
        }
      />

      <div className="card-edge flex flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <span className={cn('text-sm font-medium transition-colors motion-reduce:transition-none', passed === results.length ? 'text-success' : 'text-destructive')}>
            {t('mail.selfcheck.summary', { passed, total: results.length })}
          </span>
          <span className="num text-xs text-muted-foreground">
            {results.length > 0 ? `${Math.round((passed / results.length) * 100)}%` : '0%'}
          </span>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={results.length > 0 ? Math.round((passed / results.length) * 100) : 0}
        >
          <div className="h-full rounded-full bg-brand-gradient transition-all duration-300 motion-reduce:transition-none" style={{ width: `${results.length > 0 ? (passed / results.length) * 100 : 0}%` }} />
        </div>
      </div>

      <ul className="flex flex-col gap-2">
        {results.map((r) => (
          <li
            key={r.name}
            className={cn(
              'card-edge flex items-start gap-3 rounded-xl border p-3 transition-colors motion-reduce:transition-none',
              r.passed ? 'border-success/30 bg-success/5' : 'border-destructive/40 bg-destructive/10',
            )}
          >
            {r.passed ? (
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden="true" />
            ) : (
              <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />
            )}
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">{r.name}</p>
              <p className="mt-1 text-xs text-muted-foreground">{r.detail}</p>
              {r.error ? <p className="mt-1 text-xs text-destructive">{r.error}</p> : null}
            </div>
          </li>
        ))}
      </ul>

      {results.length === 0 ? <EmptyState title={t('mail.selfcheck.empty')} /> : null}

      <section className="card-edge flex flex-col gap-2 rounded-xl border border-border bg-card p-3 md:p-4">
        <h2 className="text-sm font-semibold text-foreground">{t('mail.selfcheck.preview')}</h2>
        <MailHtmlView html={SAMPLE} senderEmail="mallory@evil.example" title={t('mail.selfcheck.preview')} />
      </section>
    </PageContainer>
  )
}
