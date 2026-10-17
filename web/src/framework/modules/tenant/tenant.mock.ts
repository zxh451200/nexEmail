import { defineMock, genId, mockError } from '@/framework/request/mock'
import type { TenantRow } from './api'

const tid = (n: number) => `75000000000${String(10000000 + n)}`
const pid = (n: number) => `74000000000${String(10000000 + n)}`
const day = 86400000
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString()

const t = (
  n: number,
  name: string,
  domain: string,
  pkg: number,
  expireInDays: number,
  status: TenantRow['status'],
  adminUsername: string,
): TenantRow => ({
  id: tid(n),
  name,
  domain,
  packageId: pid(pkg),
  expireAt: iso(expireInDays),
  status,
  adminUsername,
  createdAt: iso(-300 + n * 15),
})

let items: TenantRow[] = [
  t(1, '星河科技 Galaxy Tech', 'galaxy.nexadmin.dev', 5, 300, 'active', 'galaxy_admin'),
  t(2, '云帆网络', 'yunfan.nexadmin.dev', 4, 180, 'active', 'yunfan'),
  t(3, 'Acme Corporation', 'acme.nexadmin.dev', 6, 540, 'active', 'acme_admin'),
  t(4, '北辰教育', 'beichen.nexadmin.dev', 7, 90, 'active', 'beichen_root'),
  t(5, 'Blue Harbor Ltd.', 'blueharbor.nexadmin.dev', 3, 45, 'active', 'bh_admin'),
  t(6, '澄明医疗', 'chengming.nexadmin.dev', 4, 20, 'active', 'cm_admin'),
  t(7, 'Northwind Traders', 'northwind.nexadmin.dev', 2, -12, 'expired', 'nw_admin'),
  t(8, '远山设计', 'yuanshan.nexadmin.dev', 2, -40, 'expired', 'ys_admin'),
  t(9, 'Globex Inc.', 'globex.nexadmin.dev', 5, 210, 'suspended', 'globex_admin'),
  t(10, '拾光公益', 'shiguang.nexadmin.dev', 8, 365, 'active', 'sg_admin'),
  t(11, 'Initech', 'initech.nexadmin.dev', 1, 7, 'active', 'initech_admin'),
  t(12, '启明物流', 'qiming.nexadmin.dev', 9, 120, 'suspended', 'qm_admin'),
  t(13, 'Umbrella Labs', 'umbrella.nexadmin.dev', 10, 700, 'active', 'umbrella_admin'),
]

const toIso = (v: unknown): string => {
  const s = String(v ?? '')
  // 日期选择器输出 yyyy-MM-dd；取正午 UTC 避免时区造成日期偏移
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T12:00:00.000Z` : s
}

const find = (id: string) => items.find((x) => x.id === id) ?? mockError(404, 'Not found')

defineMock([
  {
    method: 'GET',
    url: '/tenants',
    handler: ({ query }) => {
      const page = Math.max(1, Number(query.page) || 1)
      const pageSize = Math.max(1, Number(query.pageSize) || 10)
      const kw = String(query.keyword ?? '').trim().toLowerCase()
      let rows = items.slice()
      if (kw) {
        rows = rows.filter((r) => [r.name, r.domain, r.adminUsername].some((f) => f.toLowerCase().includes(kw)))
      }
      if (query.status) rows = rows.filter((r) => r.status === query.status)
      if (query.packageId) rows = rows.filter((r) => r.packageId === query.packageId)
      return { list: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
    },
  },
  { method: 'GET', url: '/tenants/:id', handler: ({ params }) => find(params.id) },
  {
    method: 'POST',
    url: '/tenants',
    handler: ({ body }) => {
      if (items.some((x) => x.domain === body?.domain)) mockError(409, 'Domain already exists')
      const now = new Date().toISOString()
      // adminPassword 只用于创建管理员账号，不落库
      const { adminPassword: _pwd, ...rest } = body ?? {}
      void _pwd
      const row: TenantRow = { ...rest, expireAt: toIso(rest.expireAt), id: genId(), createdAt: now }
      items = [row, ...items]
      return row
    },
  },
  {
    method: 'PUT',
    url: '/tenants/:id/renew',
    handler: ({ params, body }) => {
      const row = find(params.id)
      row.expireAt = toIso(body?.expireAt)
      if (row.status === 'expired') row.status = 'active'
      return row
    },
  },
  {
    method: 'PUT',
    url: '/tenants/:id/status',
    handler: ({ params, body }) => {
      const row = find(params.id)
      row.status = body?.status
      return row
    },
  },
  {
    method: 'PUT',
    url: '/tenants/:id',
    handler: ({ params, body }) => {
      const row = find(params.id)
      const { adminPassword: _pwd, id: _id, createdAt: _c, ...rest } = body ?? {}
      void _pwd
      void _id
      void _c
      Object.assign(row, rest, rest.expireAt ? { expireAt: toIso(rest.expireAt) } : {})
      return row
    },
  },
  {
    method: 'DELETE',
    url: '/tenants/:id',
    handler: ({ params }) => {
      items = items.filter((x) => x.id !== params.id)
      return null
    },
  },
  {
    method: 'DELETE',
    url: '/tenants',
    handler: ({ query }) => {
      const ids = String(query.ids ?? '').split(',').filter(Boolean)
      items = items.filter((x) => !ids.includes(x.id))
      return null
    },
  },
])
