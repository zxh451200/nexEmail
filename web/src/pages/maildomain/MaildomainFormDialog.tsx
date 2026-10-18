import { useEffect, useMemo, useRef } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { FormGrid, FormLayout } from '@/framework/components/FormLayout'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Textarea } from '@/framework/ui/textarea'
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@/framework/ui/form'
import { useSaveMaildomain, type Maildomain, type MaildomainForm } from './api'

export interface MaildomainFormDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editing?: Maildomain | null
}

interface FormValues {
  domain: string
  dkimSelector: string
  remark: string
}

const empty: FormValues = {
  domain: '',
  dkimSelector: '',
  remark: '',
}

function toValues(r: Maildomain): FormValues {
  return {
    domain: r.domain,
    dkimSelector: r.dkimSelector,
    remark: r.remark,
  }
}

function toBody(v: FormValues): MaildomainForm {
  return {
    domain: v.domain.trim(),
    dkimSelector: v.dkimSelector.trim(),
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
        remark: z.string(),
      }),
    [t],
  )

  const form = useForm<FormValues>({ resolver: zodResolver(schema) as never, defaultValues: empty })
  const firstFieldRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open) form.reset(editing ? toValues(editing) : empty)
  }, [open, editing, form])

  // 桌面分支（Radix Dialog）打开时已把焦点放到第一个可输入控件；手机分支（vaul Drawer）
  // autoFocus 默认 false 会 preventDefault 掉这次自动聚焦，所以这里补上，纯键盘才不用先 Tab 一遍。
  useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => firstFieldRef.current?.focus({ preventScroll: true }), 0)
    return () => window.clearTimeout(id)
  }, [open])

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
                    {/* ref 与 react-hook-form 的 field.ref 组合：既要拿到节点做初始聚焦，也不能丢掉注册 */}
                    <Input
                      {...field}
                      ref={(node) => {
                        firstFieldRef.current = node
                        field.ref(node)
                      }}
                      value={field.value as string}
                    />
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
                  {/* 留空时后端从上游 dnsZoneFile 解析在用的 selector（优先 RSA）；填了就以人工值为准，
                      所以这里只用于「要查历史选择器」的例外，不是必填项。 */}
                  {/* FormDescription 才会被 FormControl 挂进 aria-describedby：纯键盘/屏幕阅读器聚焦时能读到这条规则 */}
                  <FormDescription>{t('maildomain.field.dkimSelectorHint')}</FormDescription>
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
