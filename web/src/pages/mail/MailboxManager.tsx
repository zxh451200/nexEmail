import { useMemo, useRef, useState } from 'react'
import { FolderPlus, Pencil, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { cn } from '@/lib/utils'
import type { Id, Mailbox } from './api'
import { createMailbox, destroyEmails, destroyMailboxes, emailIdsInMailbox, renameMailbox } from './jmap'
import { destroyRounds, doomedMailboxIds, folderLabel, normalizeMailboxName } from './folders'
import { destroyOutcome, reasonKey } from './keywords'

/**
 * 文件夹管理（二期）。所有形状都按 2026-10-19 的实测：
 * · 建：`Mailbox/set.create` 的 `parentId` 认真邮箱 id（子文件夹可用）；
 * · 改：`update.name` 真生效，成功形态是 `updated:{id:null}`（判键不判真值）；
 * · 删：有子级回 `notDestroyed:{id:{type:"mailboxHasChild"}}`，**同一批里先删子级救不了父级**，
 *   所以这里按 `destroyRounds` 一轮一层地发多次请求，而不是把整棵子树塞进一个 destroy。
 */
export default function MailboxManager({
  accountId,
  mailboxes,
  onChanged,
}: {
  accountId: Id
  mailboxes: Mailbox[]
  /** 变更后回调；删除成功时带上被删掉的邮箱 id，让调用方把「正在看的文件夹」一起挑走 */
  onChanged: (deletedIds?: Id[]) => void
}) {
  const { t } = useTranslation()
  const confirm = useConfirm()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [newName, setNewName] = useState('')
  const [newParent, setNewParent] = useState<Id | ''>('')
  const [editingId, setEditingId] = useState<Id | null>(null)
  const [editName, setEditName] = useState('')

  const byId = useMemo(() => new Map(mailboxes.map((mb) => [mb.id, mb])), [mailboxes])
  const nameOf = (node: Mailbox) => node.name
  // 有 role 的是系统邮箱（收件箱/已发送/草稿/垃圾/已删除）：上游允许改名改 role，
  // 但把它们删掉会把客户端的默认视图弄坏，所以这里只让管理用户自己建的文件夹。
  const manageable = useMemo(() => mailboxes.filter((mb) => !mb.role), [mailboxes])

  // 状态位挡不住同一 tick 的两次点击（两次都读到 busy=false）；
  // 用 ref 做真正的互斥，state 只负责禁用按钮的视觉反馈。
  const busyRef = useRef(false)
  const guard = async (fn: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      // 数据面错误由代理给原因；这里只保证不把异常吞成"看起来没反应"
      const why = e instanceof Error ? e.message : String(e)
      toast.error(t('mail.folders.failed', { reason: t(reasonKey(why), { reason: why }) }))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const onCreate = () =>
    guard(async () => {
      const name = normalizeMailboxName(newName)
      if (!name) {
        toast.error(t('mail.folders.nameEmpty'))
        return
      }
      const out = await createMailbox(accountId, { name, parentId: newParent || null, sortOrder: (mailboxes.length + 1) * 10 })
      if (!out.ok || !out.id) {
        const why = out.reason ?? 'jmap/created-id-missing'
        toast.error(t('mail.folders.failed', { reason: t(reasonKey(why), { reason: why }) }))
        return
      }
      setNewName('')
      onChanged()
      toast.success(t('mail.folders.created', { name }))
    })

  const onRename = (mb: Mailbox) =>
    guard(async () => {
      const name = normalizeMailboxName(editName)
      if (!name) {
        toast.error(t('mail.folders.nameEmpty'))
        return
      }
      const out = await renameMailbox(accountId, mb.id, name)
      if (!out.ok) {
        const why = out.reason ?? 'notUpdated'
        toast.error(t('mail.folders.failed', { reason: t(reasonKey(why), { reason: why }) }))
        return
      }
      setEditingId(null)
      onChanged()
      toast.success(t('mail.folders.renamed', { name }))
    })

  const onDelete = (mb: Mailbox) =>
    guard(async () => {
      const rounds = destroyRounds(mailboxes, mb.id)
      // 确认框里**不报邮件封数**：那个数字只能来自 Mailbox/get 的 totalEmails，
      // 而这份列表是几分钟前拉的（轮询只说"有变化"），拿缓存承诺当下的事实一定会说谎。
      // 真实数字等清完再讲——那时我们手上有一手证据。
      const ok = await confirm({
        title: t('mail.folders.deleteTitle'),
        description: t('mail.folders.deleteBody', { name: mb.name }),
        confirmText: t('mail.folders.deleteConfirm'),
        destructive: true,
      })
      if (!ok) return
      // 【实测 0.16.26】上游**不允许删非空邮箱**（`notDestroyed:{id:{type:"mailboxHasEmail"}}`），
      // 也不允许删还有子级的（`mailboxHasChild`），而且同批里先删子级救不了父级。
      // 所以顺序只能是：先把子树里每个邮箱的信清干净 → 再一轮一层删邮箱。
      const doomed = doomedMailboxIds(mailboxes, mb.id)
      // **先扫完再删**：扫到上限之前不能动手，否则会出现"已经删了几千封、然后才说太多了没删"。
      const scans: Array<{ ids: Id[] }> = []
      let truncated = false
      for (const boxId of doomed) {
        const scan = await emailIdsInMailbox(accountId, boxId)
        if (scan.truncated) truncated = true
        scans.push({ ids: scan.ids })
      }
      if (truncated) {
        onChanged([])
        toast.warning(t('mail.folders.deleteTooMany'))
        return
      }
      let mailGone = 0
      const mailFailures: string[] = []
      for (const scan of scans) {
        for (let i = 0; i < scan.ids.length; i += 50) {
          const chunk = scan.ids.slice(i, i + 50)
          const res = await destroyEmails(accountId, chunk)
          // 同一套判据：只有出现在 destroyed 里的才算真删掉；静默忽略（ok 但 destroyed 空）算失败
          const out = destroyOutcome(res, chunk)
          mailGone += out.destroyed.length
          for (const f of out.failed) mailFailures.push(f.id)
        }
      }
      if (mailFailures.length > 0) {
        onChanged([])
        toast.error(t('mail.folders.mailNotCleared', { n: mailFailures.length }))
        return
      }
      const failed: Array<{ id: Id; reason: string }> = []
      const gone: Id[] = []
      for (const round of rounds) {
        const res = await destroyMailboxes(accountId, round)
        gone.push(...res.destroyed)
        failed.push(...res.failed)
        // 某轮里出现了失败（树是脏的，或上游看到的和我们不一样），
        // 后面的轮次就没意义了——父级还在，继续删只会再撞一次同一堵墙。
        if (res.failed.length > 0) break
      }
      onChanged(gone)
      if (failed.length > 0) {
        const why = failed[0].reason
        toast.error(
          t('mail.folders.deletePartial', {
            name: byId.get(failed[0].id)?.name ?? failed[0].id,
            reason: t(reasonKey(why), { reason: why }),
          }),
        )
        return
      }
      toast.success(t('mail.folders.deleted', { name: mb.name, n: gone.length, mails: mailGone }))
    })

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-muted-foreground transition-colors hover:bg-muted motion-reduce:transition-none"
      >
        <FolderPlus className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t('mail.folders.manage')}</span>
      </button>
      <ResponsiveDialog open={open} onOpenChange={setOpen} title={t('mail.folders.manage')} size="md">
        <div className="flex flex-col gap-3 p-1">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t('mail.folders.newPlaceholder')}
              aria-label={t('mail.folders.newPlaceholder')}
              className="min-w-40 flex-1"
              onKeyDown={(e) => {
                if (e.key === 'Enter') onCreate()
              }}
            />
            {/* 父级用下拉，不让人敲 id（也避免把账号 id 当父级传出去——那是当初误判「子文件夹做不了」的成因） */}
            <select
              value={newParent}
              onChange={(e) => setNewParent(e.target.value as Id | '')}
              aria-label={t('mail.folders.parent')}
              className="h-11 min-w-36 rounded-md border bg-background px-2 text-sm text-foreground"
            >
              <option value="">{t('mail.folders.parentTop')}</option>
              {mailboxes.map((mb) => (
                <option key={mb.id} value={mb.id}>
                  {folderLabel(mailboxes, mb.id, nameOf)}
                </option>
              ))}
            </select>
            <Button type="button" onClick={onCreate} disabled={busy}>
              {t('mail.folders.create')}
            </Button>
          </div>

          {manageable.length === 0 ? <p className="px-1 text-sm text-muted-foreground">{t('mail.folders.none')}</p> : null}
          <ul className="flex flex-col gap-1">
            {manageable.map((mb) => (
              <li
                key={mb.id}
                className={cn('flex min-h-11 flex-wrap items-center gap-2 rounded-lg border px-3 py-2', mb.parentId && 'ms-4')}
              >
                <span className="min-w-0 flex-1 text-sm" title={folderLabel(mailboxes, mb.id, nameOf)}>
                  {editingId === mb.id ? (
                    <Input
                      autoFocus
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      aria-label={t('mail.folders.renameTo')}
                      className="h-9"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') onRename(mb)
                        if (e.key === 'Escape') setEditingId(null)
                      }}
                    />
                  ) : (
                    folderLabel(mailboxes, mb.id, nameOf)
                  )}
                </span>
                {editingId === mb.id ? (
                  <Button type="button" size="sm" onClick={() => onRename(mb)} disabled={busy}>
                    {t('mail.folders.save')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t('mail.folders.renameTo')}
                    onClick={() => {
                      setEditingId(mb.id)
                      setEditName(mb.name)
                    }}
                  >
                    <Pencil className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}
                <Button type="button" size="sm" variant="ghost" aria-label={t('mail.folders.deleteTitle')} onClick={() => onDelete(mb)}>
                  <Trash2 className="h-4 w-4 text-destructive" aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
          <p className="px-1 text-xs text-muted-foreground">{t('mail.folders.systemNote')}</p>
        </div>
      </ResponsiveDialog>
    </>
  )
}
