import { useEffect, useMemo, useRef } from 'react'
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
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@/framework/ui/form'
import { Can } from '@/framework/auth/Can'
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
    // 后端把「没有关联用户」序列化成 idgen.ID 的零值 "0"，不是空串；
    // 直接塞给 RemoteSelect 会让它去查 id=0 的用户并显示成空白，所以这里还原成未选。
    userId: r.userId === '0' ? '' : r.userId,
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
              name="userId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('mailaccount.field.userId')}</FormLabel>
                  {/* 下拉框读内置 /users，那条路由要 user:list；只有邮箱权限时不渲染它，
                      否则每次打开这个抽屉都会吃一发 403（真机上 mock 不会告诉你）。 */}
                  <Can
                    perm="user:list"
                    fallback={
                      <p className="text-xs text-muted-foreground">
                        {t('mailaccount.field.userIdNoPerm')} <span className="num">{(field.value as string) || '0'}</span>
                      </p>
                    }
                  >
                    <FormControl>
                      <RemoteSelect url="/users" labelKey="nickname" value={field.value as string} onChange={field.onChange} />
                    </FormControl>
                  </Can>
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
                    {/* FormControl 把 FormLabel 的 htmlFor、aria-invalid 与错误提示一起接到触发按钮上，
                        否则这个按钮既没有可访问名字也读不到校验错误 */}
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="enabled">{t('mailaccount.status.enabled')}</SelectItem>
                      <SelectItem value="disabled">{t('mailaccount.status.disabled')}</SelectItem>
                    </SelectContent>
                  </Select>
                  {/* 这条不是装饰：管理员必须知道「停用」动的是上游的登录凭据，而不是删号。
                      见 internal/modules/mailaccount/directory.go:117 pushPrincipal。 */}
                  <FormDescription>{t('mailaccount.field.statusHint')}</FormDescription>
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
