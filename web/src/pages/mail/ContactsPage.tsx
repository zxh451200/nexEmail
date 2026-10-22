import { useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Pencil, Plus, Search, Trash2, Upload, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useConfirm } from '@/framework/components/ConfirmDialog'
import { DataTable, type Column } from '@/framework/components/DataTable'
import { EmptyState } from '@/framework/components/EmptyState'
import { PageContainer, PageHeader } from '@/framework/components/PageHeader'
import { ResponsiveDialog } from '@/framework/components/ResponsiveDialog'
import { Button } from '@/framework/ui/button'
import { Input } from '@/framework/ui/input'
import { Textarea } from '@/framework/ui/textarea'
import { createContact, deleteContact, listContacts, updateContact, type MailContact, type MailContactInput } from './api'
import { parseContactsCsv, toContactsCsv } from './contactsCsv'

const EMPTY: MailContactInput = { name: '', email: '', phone: '', company: '', notes: '', shared: false }

export default function ContactsPage() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const confirm = useConfirm()
  const [keyword, setKeyword] = useState('')
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<MailContact | null>(null)
  const [form, setForm] = useState<MailContactInput>(EMPTY)
  const [saving, setSaving] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)

  const contactsQ = useQuery({
    queryKey: ['mail', 'contacts', search],
    queryFn: () => listContacts(search),
    staleTime: 30_000,
  })
  const contacts = useMemo(() => contactsQ.data ?? [], [contactsQ.data])

  const openCreate = () => {
    setEditing(null)
    setForm(EMPTY)
    setOpen(true)
  }
  const openEdit = (contact: MailContact) => {
    setEditing(contact)
    setForm({ name: contact.name, email: contact.email, phone: contact.phone, company: contact.company, notes: contact.notes, shared: contact.shared })
    setOpen(true)
  }

  const save = async () => {
    if (!form.name.trim() && !form.email.trim()) {
      toast.error(t('mail.contacts.needNameOrEmail'))
      return
    }
    setSaving(true)
    try {
      if (editing) await updateContact(editing.id, form)
      else await createContact(form)
      await qc.invalidateQueries({ queryKey: ['mail', 'contacts'] })
      setOpen(false)
      toast.success(editing ? t('mail.contacts.updated') : t('mail.contacts.created'))
    } catch {
      toast.error(t('mail.contacts.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const exportCsv = () => {
    const csv = toContactsCsv(contacts)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `contacts-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const importCsv = async (file: File | undefined) => {
    if (!file) return
    setImporting(true)
    try {
      const rows = parseContactsCsv(await file.text())
      if (rows.length === 0) {
        toast.error(t('mail.contacts.importEmpty'))
        return
      }
      let ok = 0
      for (const row of rows) {
        try {
          await createContact(row)
          ok += 1
        } catch {
          // 单行失败不阻断其余行；数量在结果里交代。
        }
      }
      await qc.invalidateQueries({ queryKey: ['mail', 'contacts'] })
      if (ok === rows.length) toast.success(t('mail.contacts.imported', { n: ok }))
      else toast.warning(t('mail.contacts.importPartial', { n: rows.length, failed: rows.length - ok }))
    } finally {
      setImporting(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const remove = async (contact: MailContact) => {
    const ok = await confirm({
      title: t('mail.contacts.deleteTitle'),
      description: t('mail.contacts.deleteBody', { name: contact.name || contact.email }),
      confirmText: t('mail.contacts.delete'),
      destructive: true,
    })
    if (!ok) return
    try {
      await deleteContact(contact.id)
      await qc.invalidateQueries({ queryKey: ['mail', 'contacts'] })
      toast.success(t('mail.contacts.deleted'))
    } catch {
      toast.error(t('mail.contacts.deleteFailed'))
    }
  }

  const columns: Column<MailContact>[] = [
    {
      key: 'name',
      title: t('mail.contacts.name'),
      render: (r) => (
        <span className="flex items-center gap-2">
          <span className="font-medium text-foreground">{r.name || '—'}</span>
          {r.shared ? (
            <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
              {t('mail.contacts.shared')}
            </span>
          ) : null}
        </span>
      ),
    },
    { key: 'email', title: t('mail.contacts.email'), mobile: 'sub', render: (r) => <span className="num">{r.email || '—'}</span> },
    { key: 'phone', title: t('mail.contacts.phone'), mobile: 'hidden', render: (r) => <span className="num">{r.phone || '—'}</span> },
    { key: 'company', title: t('mail.contacts.company'), mobile: 'hidden', render: (r) => r.company || '—' },
  ]

  return (
    <PageContainer>
      <PageHeader
        title={t('mail.contacts.title')}
        description={t('mail.contacts.description')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={exportCsv} disabled={contacts.length === 0}>
              <Download className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.contacts.exportCsv')}
            </Button>
            <Button type="button" variant="outline" onClick={() => fileRef.current?.click()} disabled={importing}>
              <Upload className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.contacts.importCsv')}
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              aria-label={t('mail.contacts.importCsv')}
              onChange={(e) => void importCsv(e.target.files?.[0])}
            />
            <Button type="button" onClick={openCreate}>
              <Plus className="me-1 h-4 w-4" aria-hidden="true" />
              {t('mail.contacts.create')}
            </Button>
          </div>
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="md:w-64"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setSearch(keyword.trim())
          }}
          aria-label={t('mail.contacts.search')}
          placeholder={t('mail.contacts.search')}
        />
        <Button type="button" variant="outline" onClick={() => setSearch(keyword.trim())}>
          <Search className="me-1 h-4 w-4" aria-hidden="true" />
          {t('common.search')}
        </Button>
      </div>
      <DataTable
        columns={columns}
        data={contacts}
        rowKey="id"
        loading={contactsQ.isLoading}
        emptyText={
          contactsQ.isError ? (
            t('mail.contacts.loadFailed')
          ) : search ? (
            t('mail.contacts.emptySearch', { keyword: search })
          ) : (
            <EmptyState icon={<Users className="h-6 w-6" aria-hidden="true" />} title={t('mail.contacts.empty')} description={t('mail.contacts.emptyHint')} />
          )
        }
        rowActions={(r) =>
          r.mine ? (
            <div className="flex items-center gap-1">
              <Button type="button" size="icon" variant="ghost" className="h-11 w-11 md:h-9 md:w-9" aria-label={t('mail.contacts.edit')} onClick={() => openEdit(r)}>
                <Pencil className="h-4 w-4" aria-hidden="true" />
              </Button>
              <Button type="button" size="icon" variant="ghost" className="h-11 w-11 md:h-9 md:w-9 text-destructive" aria-label={t('mail.contacts.delete')} onClick={() => void remove(r)}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">{t('mail.contacts.sharedReadOnly')}</span>
          )
        }
      />

      <ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title={editing ? t('mail.contacts.edit') : t('mail.contacts.create')}
        size="md"
        footer={
          <div className="flex w-full justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={saving}>
              {t('common.cancel')}
            </Button>
            <Button type="button" onClick={() => void save()} disabled={saving}>
              {t('mail.contacts.save')}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3 p-1">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('mail.contacts.name')}</span>
            <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('mail.contacts.email')}</span>
            <Input type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} />
          </label>
          <div className="flex flex-wrap gap-3">
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-sm">
              <span className="text-muted-foreground">{t('mail.contacts.phone')}</span>
              <Input value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
            </label>
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-sm">
              <span className="text-muted-foreground">{t('mail.contacts.company')}</span>
              <Input value={form.company} onChange={(e) => setForm((f) => ({ ...f, company: e.target.value }))} />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('mail.contacts.notes')}</span>
            <Textarea value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} className="min-h-24" />
          </label>
          <label className="flex items-start gap-2 rounded-lg border border-border bg-muted/20 p-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4"
              checked={form.shared}
              onChange={(e) => setForm((f) => ({ ...f, shared: e.target.checked }))}
            />
            <span>
              <span className="text-foreground">{t('mail.contacts.shared')}</span>
              <span className="ms-2 text-xs text-muted-foreground">{t('mail.contacts.sharedHint')}</span>
            </span>
          </label>
        </div>
      </ResponsiveDialog>
    </PageContainer>
  )
}
