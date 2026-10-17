import { useEffect, useMemo } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { RemoteSelect } from '@/framework/components/RemoteSelect'
import { DateTimePicker } from '@/framework/components/DateTimePicker'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { FormGrid, FormLayout } from '@/framework/components/FormLayout'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/framework/ui/form'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/framework/ui/select'
import { useSaveMailaccount, type Mailaccount, type MailaccountForm } from './api'

export interface MailaccountFormDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editing?: Mailaccount | null
}

interface FormValues {
  email: string
  userId: string
  displayName: string
  quotaMb: string
  status: string
  lastSyncAt: string
}

const empty: FormValues = {
  email: '',
  userId: '',
  displayName: '',
  quotaMb: '',
  status: '',
  lastSyncAt: '',
}

function toValues(r: Mailaccount): FormValues {
  return {
    email: r.email,
    userId: r.userId,
    displayName: r.displayName,
    quotaMb: String(r.quotaMb),
    status: r.status,
    lastSyncAt: r.lastSyncAt ?? '',
  }
}

function toBody(v: FormValues): MailaccountForm {
  return {
    email: v.email.trim(),
    userId: v.userId,
    displayName: v.displayName.trim(),
    quotaMb: Math.trunc(Number(v.quotaMb) || 0),
    status: v.status.trim(),
    lastSyncAt: v.lastSyncAt || null,
  }
}

export function MailaccountFormDialog({ open, onOpenChange, editing }: MailaccountFormDialogProps) {
  const { t } = useTranslation()
  const save = useSaveMailaccount()

  const schema = useMemo(
    () =>
      z.object({
        email: z.string().trim().max(255).min(1, t('mailaccount.validation.emailRequired')),
        userId: z.string(),
        displayName: z.string().trim().max(255),
        quotaMb: z.string().regex(/^-?\d*$/),
        status: z.string().trim().max(255),
        lastSyncAt: z.string(),
      }),
    [t],
  )

  const form = useForm<FormValues>({ resolver: zodResolver(schema) as never, defaultValues: empty })

  useEffect(() => {
    if (open) form.reset(editing ? toValues(editing) : empty)
  }, [open, editing, form])

  const onSubmit = form.handleSubmit(async (v) => {
    try {
      await save.mutateAsync({ id: editing?.id, data: toBody(v) })
      toast.success(t('common.operateSuccess'))
      onOpenChange(false)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('common.operateFailed'))
    }
  })

  const formId = 'mailaccount-form'

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? t('mailaccount.action.edit') : t('mailaccount.action.add')}
      footer={
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form={formId} disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </>
      }
    >
      <Form {...form}>
        <FormLayout id={formId} onSubmit={onSubmit} showRequiredHint>
          <FormGrid cols={1}>
            <FormField
              control={form.control}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.email')}</FormLabel>
                  <FormControl>
                    <Input {...field} value={field.value as string} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="userId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.userId')}</FormLabel>
                  <FormControl>
                    <RemoteSelect url="/users" labelKey="nickname" value={field.value as string} onChange={field.onChange} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="displayName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.displayName')}</FormLabel>
                  <FormControl>
                    <Input {...field} value={field.value as string} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="quotaMb"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.quotaMb')}</FormLabel>
                  <FormControl>
                    <Input {...field} value={field.value as string} type="number" inputMode="numeric" step={1} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="status"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.status')}</FormLabel>
                  {/* 后端 isEnabled 认 enabled/disabled，留空按启用处理，所以只给这两个值 */}
                  <Select value={(field.value as string) || 'enabled'} onValueChange={field.onChange}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="enabled">{t('mailaccount.status.enabled')}</SelectItem>
                      <SelectItem value="disabled">{t('mailaccount.status.disabled')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="lastSyncAt"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.lastSyncAt')}</FormLabel>
                  <FormControl>
                    <DateTimePicker value={field.value as string} onChange={field.onChange} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </FormGrid>
        </FormLayout>
      </Form>
    </ResponsiveDialog>
  )
}
