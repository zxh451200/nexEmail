import { useFormContext } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { useLanguages } from '@/framework/i18n/useLanguages'
import { type SetupValues } from '../schema'
import { SelectField, TextField, TimezoneField } from '../Fields'

export function AdminStep() {
  const { t } = useTranslation()
  const { languages } = useLanguages()

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <TextField name="admin.username" label={t('setup.admin.username')} autoComplete="username" />
        <TextField name="admin.siteName" label={t('setup.admin.siteName')} />
        <TextField name="admin.password" label={t('setup.admin.password')} type="password" autoComplete="new-password" />
        <TextField name="admin.confirm" label={t('setup.admin.confirm')} type="password" autoComplete="new-password" />
        <SelectField
          name="admin.language"
          label={t('setup.admin.language')}
          options={(languages.length ? languages : [{ code: 'zh-CN', name: '简体中文' }, { code: 'en-US', name: 'English' }]).map((l) => ({ value: l.code, label: l.name }))}
        />
        <TimezoneField name="admin.timezone" label={t('setup.admin.timezone')} />
      </div>
    </div>
  )
}

export function ConfirmSummary() {
  const { t } = useTranslation()
  const { getValues } = useFormContext<SetupValues>()
  const v = getValues()
  const rows: [string, string][] = [
    [t('setup.db.type'), `${v.db.type} · ${v.db.host}:${v.db.port}`],
    [t('setup.db.database'), `${v.db.database}${v.db.autoCreate ? ` (${t('setup.db.autoCreate')})` : ''}`],
    [t('setup.admin.username'), v.admin.username],
    [t('setup.admin.siteName'), v.admin.siteName],
    [t('setup.admin.language'), `${v.admin.language} · ${v.admin.timezone}`],
  ]
  return (
    <div className="space-y-3">
      <dl className="divide-y divide-border rounded-lg border border-border text-sm">
        {rows.map(([k, val]) => (
          <div key={k} className="flex flex-col gap-1 px-3 py-2 md:flex-row md:gap-4">
            <dt className="shrink-0 text-muted-foreground md:w-40">{k}</dt>
            <dd className="min-w-0 break-words">{val}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">{t('setup.defaultsNote')}</p>
    </div>
  )
}
