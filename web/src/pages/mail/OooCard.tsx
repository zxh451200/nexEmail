import { useEffect, useRef, useState } from 'react'
import { Loader2, Save } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Can } from '@/framework/auth/Can'
import { DateTimePicker } from '@/framework/components/DateTimePicker'
import { FormGrid, FormGridFull, FormLayout } from '@/framework/components/FormLayout'
import { Input } from '@/framework/ui/input'
import { Switch } from '@/framework/ui/switch'
import { Textarea } from '@/framework/ui/textarea'
import { Button } from '@/framework/ui/button'
import { cn } from '@/lib/utils'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { formatFullDate, toJmapDateTime, type Id } from './api'
import { getVacationResponse, setVacationResponse } from './jmap'

interface Form {
  isEnabled: boolean
  fromDate: string
  toDate: string
  subject: string
  textBody: string
}

const EMPTY: Form = { isEnabled: false, fromDate: '', toDate: '', subject: '', textBody: '' }

export interface OooCardProps {
  accountId: Id | null
  className?: string
}

/**
 * 外出自动回复：JMAP VacationResponse/get + set。
 * 只有一个对象（id 固定 'vacation'），不写 Sieve 脚本，也不碰 ManageSieve。
 */
export default function OooCard({ accountId, className }: OooCardProps) {
  const { t, i18n } = useTranslation()
  const [form, setFormState] = useState<Form>(EMPTY)
  const [existingId, setExistingId] = useState<Id | null>(null)
  const [saving, setSaving] = useState(false)
  // 用户改过但还没保存：refetch 回来的值不许把他正在输入的草稿盖掉。
  const dirtyRef = useRef(false)
  // editSeq 记录"用户在这一次保存开始之后又改过没有"：保存是异步的，
  // 回包里的服务端值是**提交那一刻**的，直接写回会把期间的新输入吃掉。
  const editSeqRef = useRef(0)
  const qc = useQueryClient()

  const setForm = (updater: (prev: Form) => Form) => {
    dirtyRef.current = true
    editSeqRef.current += 1
    setFormState(updater)
  }

  const q = useQuery({
    queryKey: ['mail', 'vacation', accountId],
    enabled: !!accountId,
    queryFn: () => getVacationResponse(accountId!),
  })

  // 服务端是真相：每次拿到新数据都同步回来。以前这里用 loaded 上了个一次性闩，
  // 保存成功后重开面板读到的还是旧状态（真机实测：get 已回 isEnabled:true，界面仍显示「关闭」）。
  useEffect(() => {
    const v = q.data
    if (!v) return
    setExistingId(v.id ?? 'singleton')
    if (dirtyRef.current) return
    setFormState({
      isEnabled: !!v.isEnabled,
      fromDate: v.fromDate ?? '',
      toDate: v.toDate ?? '',
      subject: v.subject ?? '',
      textBody: v.textBody ?? '',
    })
  }, [q.data])

  const onSave = async () => {
    if (!accountId) return
    if (form.isEnabled && !form.textBody.trim()) {
      toast.error(t('mail.ooo.needText'))
      return
    }
    const seqAtSave = editSeqRef.current
    setSaving(true)
    try {
      const from = toJmapDateTime(form.fromDate)
      const to = toJmapDateTime(form.toDate)
      if (from && to && new Date(to) <= new Date(from)) {
        toast.error(t('mail.ooo.rangeInvalid'))
        return
      }
      const next = await setVacationResponse(accountId, {
        isEnabled: form.isEnabled,
        fromDate: from,
        toDate: to,
        subject: form.subject,
        textBody: form.textBody,
      }, existingId)
      // 写没写进去要看 set 的响应（notUpdated / 缺 updated 键都算失败）。
      // 以前是无条件 `toast.success`，等于方法调用没炸就说「已保存」——
      // 而 JMAP 里对象级失败是放在 notUpdated 里的，方法本身照样 ok。
      if (!next) {
        toast.error(t('mail.ooo.saveFailed'))
        return
      }
      setExistingId(next.id)
      // 本地先按刚写进去的值显示，再让 get 回来对齐：两边都省不掉——
      // 只 invalidate 会让状态慢一帧，只改本地则拿不到服务端规范化后的值。
      // 但如果用户在保存期间又改了，就**不要**用旧回包覆盖新输入（那会让打字丢掉）。
      dirtyRef.current = false
      if (editSeqRef.current === seqAtSave) {
        setFormState((f) => ({
          ...f,
          isEnabled: !!next.isEnabled,
          fromDate: next.fromDate ?? '',
          toDate: next.toDate ?? '',
          subject: next.subject ?? '',
          textBody: next.textBody ?? '',
        }))
      }
      void qc.invalidateQueries({ queryKey: ['mail', 'vacation', accountId] })
      toast.success(t('mail.ooo.saved'))
    } catch {
      toast.error(t('mail.ooo.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  if (!accountId) {
    return (
      <div className={className}>
        <p className="text-sm text-muted-foreground">{t('mail.list.noAccount')}</p>
      </div>
    )
  }

  return (
    <section className={className}>
      <div className="card-edge rounded-xl border border-border bg-card p-3 md:p-4">
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-muted/30 p-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">{t('mail.ooo.title')}</h3>
            <p className="mt-1 text-xs text-muted-foreground">{t('mail.ooo.description')}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-xs font-medium transition-colors motion-reduce:transition-none',
                form.isEnabled ? 'bg-success/15 text-success' : 'bg-muted text-muted-foreground',
              )}
            >
              {form.isEnabled ? t('mail.ooo.on') : t('mail.ooo.off')}
            </span>
            <Switch
              checked={form.isEnabled}
              aria-label={t('mail.ooo.title')}
              onCheckedChange={(v) => setForm((f) => ({ ...f, isEnabled: v }))}
            />
          </div>
        </div>

        <FormLayout className="mt-4 gap-4">
          <FormGrid cols={2}>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="ooo-from">
                {t('mail.ooo.fromDate')}
              </label>
              <DateTimePicker
                id="ooo-from"
                value={form.fromDate || null}
                onChange={(v) => setForm((f) => ({ ...f, fromDate: v }))}
                placeholder={t('mail.ooo.fromDatePlaceholder')}
              />
              {form.fromDate ? <p className="num w-fit rounded-lg bg-muted px-2 py-0.5 text-xs text-foreground">{formatFullDate(form.fromDate, i18n.language)}</p> : null}
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="ooo-to">
                {t('mail.ooo.toDate')}
              </label>
              <DateTimePicker
                id="ooo-to"
                value={form.toDate || null}
                onChange={(v) => setForm((f) => ({ ...f, toDate: v }))}
                placeholder={t('mail.ooo.toDatePlaceholder')}
              />
              {form.toDate ? <p className="num w-fit rounded-lg bg-muted px-2 py-0.5 text-xs text-foreground">{formatFullDate(form.toDate, i18n.language)}</p> : null}
            </div>
            <FormGridFull>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="ooo-subject">
                  {t('mail.ooo.subject')}
                </label>
                <Input
                  id="ooo-subject"
                  className="min-h-11"
                  value={form.subject}
                  onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))}
                  placeholder={t('mail.ooo.subjectPlaceholder')}
                />
              </div>
            </FormGridFull>
            <FormGridFull>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="ooo-text">
                  {t('mail.ooo.textBody')}
                </label>
                <Textarea
                  id="ooo-text"
                  rows={5}
                  value={form.textBody}
                  onChange={(e) => setForm((f) => ({ ...f, textBody: e.target.value }))}
                  placeholder={t('mail.ooo.textPlaceholder')}
                />
                <p className="text-xs text-muted-foreground">{t('mail.ooo.textHint')}</p>
              </div>
            </FormGridFull>
          </FormGrid>

          <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
            <Can perm="mail:use">
              <Button type="button" onClick={() => void onSave()} disabled={saving}>
                {saving ? <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="me-1 h-4 w-4" aria-hidden="true" />}
                {t('mail.ooo.save')}
              </Button>
            </Can>
          </div>
        </FormLayout>
      </div>
    </section>
  )
}
