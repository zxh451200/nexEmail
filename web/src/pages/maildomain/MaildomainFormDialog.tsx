import { useEffect, useMemo } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { DateTimePicker } from '@/framework/components/DateTimePicker'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { FormGrid, FormLayout } from '@/framework/components/FormLayout'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Textarea } from '@/framework/ui/textarea'
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/framework/ui/form'
import { useSaveMaildomain, type Maildomain, type MaildomainForm } from './api'

export interface MaildomainFormDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editing?: Maildomain | null
}

interface FormValues {
  domain: string
  dkimSelector: string
  checkedAt: string
  checkResult: string
  remark: string
}

const empty: FormValues = {
  domain: '',
  dkimSelector: '',
  checkedAt: '',
  checkResult: '',
  remark: '',
}

function toValues(r: Maildomain): FormValues {
  return {
    domain: r.domain,
    dkimSelector: r.dkimSelector,
    checkedAt: r.checkedAt ?? '',
    checkResult: r.checkResult,
    remark: r.remark,
  }
}

function toBody(v: FormValues): MaildomainForm {
  return {
    domain: v.domain.trim(),
    dkimSelector: v.dkimSelector.trim(),
    checkedAt: v.checkedAt || null,
    checkResult: v.checkResult,
    remark: v.remark,
  }
}

export function MaildomainFormDialog({ open, onOpenChange, editing }: MaildomainFormDialogProps) {
  const { t } = useTranslation()
  const save = useSaveMaildomain()

  const schema = useMemo(
    () =>
      z.object({
        domain: z.string().trim().max(255).min(1, t('maildomain.validation.domainRequired')),
        dkimSelector: z.string().trim().max(255),
        checkedAt: z.string(),
        checkResult: z.string(),
        remark: z.string(),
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

  const formId = 'maildomain-form'

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? t('maildomain.action.edit') : t('maildomain.action.add')}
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
              name="domain"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('maildomain.field.domain')}</FormLabel>
                  <FormControl>
                    <Input {...field} value={field.value as string} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="dkimSelector"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('maildomain.field.dkimSelector')}</FormLabel>
                  <FormControl>
                    <Input {...field} value={field.value as string} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="checkedAt"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('maildomain.field.checkedAt')}</FormLabel>
                  <FormControl>
                    <DateTimePicker value={field.value as string} onChange={field.onChange} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="checkResult"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('maildomain.field.checkResult')}</FormLabel>
                  <FormControl>
                    <Textarea rows={3} {...field} value={field.value as string} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="remark"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('maildomain.field.remark')}</FormLabel>
                  <FormControl>
                    <Textarea rows={3} {...field} value={field.value as string} />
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
