import { useState } from 'react'
import { FormProvider, useForm } from 'react-hook-form'
import { useNavigate } from 'react-router-dom'
import { useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { zodResolver } from '@hookform/resolvers/zod'
import { CheckCircle2, Circle, Hexagon, Loader2, XCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { LanguageSwitch } from '@/framework/i18n/LanguageSwitch'
import { api } from '@/framework/request/http'
import { ThemeToggle } from '@/framework/theme/ThemeToggle'
import { Button } from '@/framework/ui/button'
import { Progress } from '@/framework/ui/progress'
import { cn } from '@/lib/utils'
import { buildSchema, defaultValues, STEP_FIELDS, type SetupValues } from './schema'
import { AdminStep, ConfirmSummary } from './steps/ConfigSteps'
import { DbStep, EnvStep } from './steps/ConnectionSteps'

const STEPS = ['env', 'db', 'admin', 'confirm'] as const
const EXEC_STEPS = ['writeConfig', 'migrate', 'seed', 'createAdmin', 'writeMark'] as const
const LAST_STEP = STEPS.length - 1

type ExecStatus = 'pending' | 'running' | 'done' | 'failed'
type Phase = 'idle' | 'running' | 'done' | 'failed'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function ExecutionProgress({ statuses, error }: { statuses: Record<string, ExecStatus>; error?: string }) {
  const { t } = useTranslation()
  const done = EXEC_STEPS.filter((k) => statuses[k] === 'done').length
  return (
    <div className="space-y-4" aria-live="polite">
      <Progress value={(done / EXEC_STEPS.length) * 100} />
      <ul className="divide-y divide-border rounded-lg border border-border">
        {EXEC_STEPS.map((k) => {
          const s = statuses[k]
          return (
            <li key={k} className="flex min-h-11 items-center gap-3 px-3 py-2 text-sm">
              {s === 'done' && <CheckCircle2 className="size-4 text-success" aria-hidden="true" />}
              {s === 'running' && <Loader2 className="size-4 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />}
              {s === 'failed' && <XCircle className="size-4 text-destructive" aria-hidden="true" />}
              {s === 'pending' && <Circle className="size-4 text-muted-foreground" aria-hidden="true" />}
              <span className={cn(s === 'pending' && 'text-muted-foreground')}>{t(`setup.exec.${k}`)}</span>
            </li>
          )
        })}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

export default function SetupWizard() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [step, setStep] = useState(0)
  const [phase, setPhase] = useState<Phase>('idle')
  const [statuses, setStatuses] = useState<Record<string, ExecStatus>>({})
  const [error, setError] = useState<string>()

  const schema = useMemo(() => buildSchema(t), [t])
  const form = useForm<SetupValues>({
    resolver: zodResolver(schema),
    defaultValues: defaultValues(i18n.language),
    mode: 'onTouched',
  })

  const next = async () => {
    const fields = STEP_FIELDS[step]
    if (fields.length) {
      const ok = await form.trigger(fields as never[])
      if (!ok) return
    }
    setStep((s) => Math.min(s + 1, LAST_STEP))
  }

  const execute = async () => {
    const values = form.getValues()
    const { confirm: _confirm, ...admin } = values.admin
    setError(undefined)
    setPhase('running')
    setStatuses(Object.fromEntries(EXEC_STEPS.map((k, i) => [k, i === 0 ? 'running' : 'pending'])))
    try {
      const res = await api.post<{ steps: { key: string; status: string; message?: string }[] }>(
        '/setup/execute',
        { ...values, admin },
        { silent: true },
      )
      for (let i = 0; i < EXEC_STEPS.length; i++) {
        const r = res.steps.find((s) => s.key === EXEC_STEPS[i])
        await sleep(350)
        if (r?.status === 'failed') {
          setStatuses((s) => ({ ...s, [EXEC_STEPS[i]]: 'failed' }))
          setError(r.message)
          setPhase('failed')
          return
        }
        setStatuses((s) => ({
          ...s,
          [EXEC_STEPS[i]]: 'done',
          ...(EXEC_STEPS[i + 1] ? { [EXEC_STEPS[i + 1]]: 'running' } : {}),
        }))
      }
      setPhase('done')
    } catch (e) {
      setStatuses((s) => {
        const running = EXEC_STEPS.find((k) => s[k] === 'running') ?? EXEC_STEPS[0]
        return { ...s, [running]: 'failed' }
      })
      setError(e instanceof Error ? e.message : t('error.unknown'))
      setPhase('failed')
    }
  }

  const finish = () => {
    qc.setQueryData(['system', 'status'], { initialized: true })
    navigate('/login', { replace: true })
  }

  const locked = phase === 'running' || phase === 'done'

  return (
    <div className="tech-grid relative min-h-dvh bg-background px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-16 lg:py-8">
      <div className="absolute end-4 top-4 flex items-center gap-1">
        <LanguageSwitch />
        <ThemeToggle />
      </div>
      <main className="glass mx-auto w-full max-w-3xl rounded-xl border border-border p-4 md:p-8">
        <header className="mb-6 flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <Hexagon className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h1 className="text-xl font-semibold">{t('setup.title')}</h1>
            <p className="text-sm text-muted-foreground">{t('setup.subtitle')}</p>
          </div>
        </header>

        <ol className="mb-6 hidden items-center gap-2 md:flex" aria-label={t('setup.steps')}>
          {STEPS.map((k, i) => (
            <li key={k} className="flex flex-1 items-center gap-2" aria-current={i === step ? 'step' : undefined}>
              <span
                className={cn(
                  'num flex size-7 shrink-0 items-center justify-center rounded-full border text-xs',
                  i < step && 'border-primary bg-primary text-primary-foreground',
                  i === step && 'border-primary text-primary',
                  i > step && 'border-border text-muted-foreground',
                )}
              >
                {i + 1}
              </span>
              <span className={cn('truncate text-xs', i === step ? 'font-medium text-foreground' : 'text-muted-foreground')}>{t(`setup.step.${k}`)}</span>
            </li>
          ))}
        </ol>
        <div className="mb-6 space-y-2 md:hidden">
          <p className="num text-sm text-muted-foreground">
            {step + 1} / {STEPS.length} · <span className="text-foreground">{t(`setup.step.${STEPS[step]}`)}</span>
          </p>
          <Progress value={((step + 1) / STEPS.length) * 100} className="h-1.5" />
        </div>

        <FormProvider {...form}>
          <form
            onSubmit={(e) => e.preventDefault()}
            noValidate
            className="space-y-6 [&_input]:text-base md:[&_input]:text-sm"
          >
            <section aria-labelledby="step-title">
              <h2 id="step-title" className="mb-4 text-base font-medium">
                {t(`setup.step.${STEPS[step]}`)}
              </h2>
              {step === 0 && <EnvStep />}
              {step === 1 && <DbStep />}
              {step === 2 && <AdminStep />}
              {step === 3 && (phase === 'idle' ? <ConfirmSummary /> : <ExecutionProgress statuses={statuses} error={error} />)}
            </section>

            <div className="flex flex-col-reverse gap-3 border-t border-border pt-4 sm:flex-row sm:justify-between">
              <Button type="button" variant="outline" disabled={step === 0 || locked} onClick={() => { setPhase('idle'); setStep((s) => s - 1) }}>
                {t('common.prev')}
              </Button>
              <div className="flex flex-col-reverse gap-3 sm:flex-row">
                {step < LAST_STEP && (
                  <Button type="button" onClick={next}>
                    {t('common.next')}
                  </Button>
                )}
                {step === LAST_STEP && phase !== 'done' && (
                  <Button type="button" onClick={execute} disabled={phase === 'running'}>
                    {phase === 'running' && <Loader2 className="me-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                    {phase === 'failed' ? t('setup.retry') : t('setup.execute')}
                  </Button>
                )}
                {phase === 'done' && (
                  <Button type="button" onClick={finish}>
                    {t('setup.goLogin')}
                  </Button>
                )}
              </div>
            </div>
          </form>
        </FormProvider>
      </main>
    </div>
  )
}
