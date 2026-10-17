import { defineMock, genId, mockError } from '@/framework/request/mock'
import type {
  IssuedPassword,
  Mailaccount,
  MailaccountAlias,
  MailaccountForm,
  MailaccountPassword,
  MailaccountPasswordForm,
  ProvisionResult,
} from './api'

const T = '2025-03-01T10:00:00.000Z'

/** 后端开通成功后写回的字段（见 internal/modules/mailaccount/provision.go）。 */
const provisionPatch = (email: string) => ({
  stalwartDomainId: `dom-${email.split('@')[1] ?? 'example.com'}`,
  stalwartAccountId: `prin-${email.split('@')[0] ?? 'user'}`,
  provisioned: true,
  lastSyncAt: new Date().toISOString(),
})

let items: Mailaccount[] = [
  {
    id: '1880000000000000001',
    email: 'alice@mail.example.com',
    userId: '',
    displayName: 'Alice Zhang',
    quotaMb: 1024,
    status: 'enabled',
    lastSyncAt: '2025-03-01T10:00:00.000Z',
    stalwartAccountId: 'prin-alice',
    stalwartDomainId: 'dom-mail.example.com',
    provisioned: true,
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000002',
    email: 'bob@mail.example.com',
    userId: '',
    displayName: 'Bob Li',
    quotaMb: 2048,
    status: 'enabled',
    lastSyncAt: '2025-03-02T10:00:00.000Z',
    stalwartAccountId: 'prin-bob',
    stalwartDomainId: 'dom-mail.example.com',
    provisioned: true,
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000003',
    email: 'carol@mail.example.com',
    userId: '',
    displayName: 'Carol Wang',
    quotaMb: 512,
    status: 'enabled',
    lastSyncAt: null,
    stalwartAccountId: '',
    stalwartDomainId: '',
    provisioned: false,
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000004',
    email: 'dave@mail.example.com',
    userId: '',
    displayName: 'Dave Chen',
    quotaMb: 4096,
    status: 'disabled',
    lastSyncAt: null,
    stalwartAccountId: '',
    stalwartDomainId: '',
    provisioned: false,
    createdAt: T,
    updatedAt: T,
  },
  // 这一行专门用来演示「邮件服务未配置」：真实环境是缺 NEXADMIN_MAIL_URL / ADMIN_KEY，
  // mock 里没有配置可言，就用固定 id 触发 503，方便把抽屉里的错误态点通。
  {
    id: '1880000000000000005',
    email: 'eve@mail.example.com',
    userId: '',
    displayName: 'Eve Liu',
    quotaMb: 1024,
    status: 'enabled',
    lastSyncAt: null,
    stalwartAccountId: '',
    stalwartDomainId: '',
    provisioned: false,
    createdAt: T,
    updatedAt: T,
  },
  // 这一行已开通，但每次推上游都失败：用来演示别名「先推上游、失败就不落库」的 503 分支。
  {
    id: '1880000000000000006',
    email: 'zoe@mail.example.com',
    userId: '',
    displayName: 'Zoe Sun',
    quotaMb: 1024,
    status: 'enabled',
    lastSyncAt: '2025-03-01T10:00:00.000Z',
    stalwartAccountId: 'prin-zoe',
    stalwartDomainId: 'dom-mail.example.com',
    provisioned: true,
    createdAt: T,
    updatedAt: T,
  },
]

const UNCONFIGURED_ID = '1880000000000000005'
const UPSTREAM_DOWN_ID = '1880000000000000006'
const NOT_CONFIGURED_MSG = '邮件服务未配置：请设置环境变量 NEXADMIN_MAIL_URL 与 NEXADMIN_MAIL_ADMIN_KEY'
const UPSTREAM_DOWN_MSG = '上游邮件服务暂时不可用，别名未保存'

/** 口令台账：account id → 行。行里绝不放明文（明文只在签发响应里出现一次）。 */
let passwords: MailaccountPassword[] = [
  {
    id: '1881000000000000001',
    accountId: '1880000000000000001',
    label: '默认口令',
    appPasswordId: 'apd-1001',
    revoked: false,
    lastUsedAt: '2025-03-06T08:30:00.000Z',
    createdAt: '2025-03-01T10:00:00.000Z',
    updatedAt: '2025-03-01T10:00:00.000Z',
  },
  {
    id: '1881000000000000002',
    accountId: '1880000000000000001',
    label: '旧手机（已丢）',
    appPasswordId: 'apd-1002',
    revoked: true,
    lastUsedAt: '2025-02-11T02:00:00.000Z',
    createdAt: '2025-02-01T10:00:00.000Z',
    updatedAt: '2025-02-12T10:00:00.000Z',
  },
  {
    id: '1881000000000000003',
    accountId: '1880000000000000002',
    label: '默认口令',
    appPasswordId: 'apd-1003',
    revoked: false,
    lastUsedAt: null,
    createdAt: '2025-03-02T10:00:00.000Z',
    updatedAt: '2025-03-02T10:00:00.000Z',
  },
]

const find = (id: string) => items.find((x) => x.id === id) ?? mockError(404, 'Not found')
const order = (a: Mailaccount, b: Mailaccount) => b.id.localeCompare(a.id)

/** 形如 xxxx-xxxx-xxxx-xxxx 的应用专用口令（只是 mock 数据）。 */
function randomAppPassword(): string {
  const chunk = () =>
    Array.from({ length: 4 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('')
  return [chunk(), chunk(), chunk(), chunk()].join('-')
}

const ledgerOf = (accountId: string) =>
  passwords.filter((x) => x.accountId === accountId).sort((a, b) => b.id.localeCompare(a.id))

/**
 * 别名台账：本地行带 accountId（接口响应里不含它，见 alias.go 的 AliasView）。
 * 增删都改这个数组，GET 立刻能读到，模拟「先推上游成功才落库」之后的台账。
 */
type AliasRow = MailaccountAlias & { accountId: string }

let aliases: AliasRow[] = [
  { id: '1882000000000000001', accountId: '1880000000000000001', alias: 'support@mail.example.com' },
  { id: '1882000000000000002', accountId: '1880000000000000001', alias: 'alice.zhang@mail.example.com' },
  // 上游故障账号也留一条，方便看到删除同样会被 503 挡住
  { id: '1882000000000000003', accountId: UPSTREAM_DOWN_ID, alias: 'sales@mail.example.com' },
]

/** 与 model.go 的 domainOf 一致：必须恰好一个 @，且左右都非空。 */
const mockDomainOf = (email: string) => {
  const e = email.toLowerCase().trim()
  const parts = e.split('@')
  if (parts.length !== 2) return ''
  const [local, domain] = parts
  return local && domain ? domain : ''
}

const aliasesOf = (accountId: string) => aliases.filter((x) => x.accountId === accountId)

// 固定路径必须先于 /:id 注册
defineMock([
  {
    method: 'GET',
    url: '/mailaccounts',
    handler: ({ query }) => {
      let rows = items.slice()
      const kw = String(query.keyword ?? '').trim().toLowerCase()
      if (kw) rows = rows.filter((x) => x.email.toLowerCase().includes(kw) || x.displayName.toLowerCase().includes(kw) || x.status.toLowerCase().includes(kw))
      if (query.userId) rows = rows.filter((x) => x.userId === query.userId)
      rows.sort(order)
      const page = Number(query.page ?? 1)
      const pageSize = Number(query.pageSize ?? 10)
      return { list: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
    },
  },
  {
    method: 'POST',
    url: '/mailaccounts',
    handler: ({ body }) => {
      const now = new Date().toISOString()
      const f = body as MailaccountForm
      const row: Mailaccount = {
        ...f,
        id: genId(),
        stalwartAccountId: '',
        stalwartDomainId: '',
        provisioned: false,
        createdAt: now,
        updatedAt: now,
      }
      items = [...items, row]
      return row
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts',
    handler: ({ query }) => {
      const ids = String(query.ids ?? '').split(',')
      items = items.filter((x) => !ids.includes(x.id))
      passwords = passwords.filter((x) => !ids.includes(x.accountId))
      aliases = aliases.filter((x) => !ids.includes(x.accountId))
      return null
    },
  },
  { method: 'GET', url: '/mailaccounts/:id', handler: ({ params }) => find(params.id) },
  {
    method: 'PUT',
    url: '/mailaccounts/:id',
    handler: ({ params, body }) => {
      const cur = find(params.id)
      const next: Mailaccount = { ...cur, ...(body as MailaccountForm), id: cur.id, updatedAt: new Date().toISOString() }
      items = items.map((x) => (x.id === cur.id ? next : x))
      return next
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id',
    handler: ({ params }) => {
      items = items.filter((x) => x.id !== params.id)
      passwords = passwords.filter((x) => x.accountId !== params.id)
      aliases = aliases.filter((x) => x.accountId !== params.id)
      return null
    },
  },

  // ---- 开通 ----
  {
    method: 'POST',
    url: '/mailaccounts/:id/provision',
    handler: ({ params }): ProvisionResult => {
      const cur = find(params.id)
      if (cur.id === UNCONFIGURED_ID) mockError(503, NOT_CONFIGURED_MSG)
      if (cur.provisioned) {
        mockError(409, '该邮箱已开通；要更换凭据请在「应用专用口令」里签发新口令并吊销旧的')
      }
      const now = new Date().toISOString()
      const next: Mailaccount = { ...cur, ...provisionPatch(cur.email), updatedAt: now }
      items = items.map((x) => (x.id === cur.id ? next : x))
      // 与后端一致：开通会签第一把口令，但明文只加密落库，不回传。
      passwords = [
        {
          id: genId(),
          accountId: cur.id,
          label: '默认口令',
          appPasswordId: `apd-${cur.id.slice(-4)}`,
          revoked: false,
          lastUsedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        ...passwords,
      ]
      return { accountId: cur.id, provisioned: true }
    },
  },

  // ---- 应用专用口令 ----
  {
    method: 'GET',
    url: '/mailaccounts/:id/passwords',
    handler: ({ params }) => {
      find(params.id) // 账号不存在时与后端一样返回 404
      return ledgerOf(params.id)
    },
  },
  {
    method: 'POST',
    url: '/mailaccounts/:id/passwords',
    handler: ({ params, body }): IssuedPassword => {
      const cur = find(params.id)
      if (cur.id === UNCONFIGURED_ID) mockError(503, NOT_CONFIGURED_MSG)
      if (!cur.provisioned) mockError(409, '邮箱尚未开通，无法签发口令')
      if (!/^(enabled|active|1|true|正常)$/i.test(cur.status.trim() || 'enabled')) mockError(409, '邮箱已停用，先启用再签发口令')
      const f = (body ?? {}) as MailaccountPasswordForm
      const now = new Date().toISOString()
      const row: MailaccountPassword = {
        id: genId(),
        accountId: cur.id,
        label: String(f.label ?? '').trim() || '应用专用口令',
        appPasswordId: `apd-${genId().slice(-6)}`,
        revoked: false,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      }
      passwords = [row, ...passwords]
      // 明文只出现在这一个响应里
      return { ...row, password: randomAppPassword() }
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id/passwords/:pid',
    handler: ({ params }) => {
      find(params.id)
      const row = passwords.find((x) => x.id === params.pid && x.accountId === params.id)
      if (!row) mockError(404, 'Not found')
      if (!row.revoked) {
        const now = new Date().toISOString()
        passwords = passwords.map((x) => (x.id === row.id ? { ...x, revoked: true, updatedAt: now } : x))
      }
      return { revoked: true }
    },
  },

  // ---- 别名（规则照抄 alias.go：完整地址 / 同域 / 不等于主地址 / 不重复 / 先推上游） ----
  {
    method: 'GET',
    url: '/mailaccounts/:id/aliases',
    handler: ({ params }) => {
      find(params.id) // 账号不存在时与后端一样 404
      return aliasesOf(params.id)
    },
  },
  {
    method: 'POST',
    url: '/mailaccounts/:id/aliases',
    handler: ({ params, body }): MailaccountAlias => {
      const cur = find(params.id)
      // 与后端同序：形状校验 → 开通状态 → 同域/重复 → 推上游
      const alias = String((body as { alias?: string } | null)?.alias ?? '').toLowerCase().trim()
      if (!alias) mockError(400, '别名不能为空')
      if (alias.length > 255) mockError(400, '别名过长（最多 255 字符）')
      if (!mockDomainOf(alias)) mockError(400, '别名必须是完整邮箱地址')
      if (!cur.provisioned) mockError(400, '账号尚未开通，无法添加别名')
      if (alias === cur.email.toLowerCase()) mockError(400, '别名与主地址相同')
      if (mockDomainOf(alias) !== mockDomainOf(cur.email)) mockError(400, '别名必须与邮箱同域')
      if (aliasesOf(params.id).some((x) => x.alias === alias)) mockError(409, '别名已存在')
      // 上游不可用：先推 Stalwart 失败就不落库（503）
      if (cur.id === UNCONFIGURED_ID) mockError(503, NOT_CONFIGURED_MSG)
      if (cur.id === UPSTREAM_DOWN_ID) mockError(503, UPSTREAM_DOWN_MSG)
      const row: AliasRow = { id: genId(), accountId: cur.id, alias }
      aliases = [...aliases, row]
      return { id: row.id, alias: row.alias }
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id/aliases/:aid',
    handler: ({ params }) => {
      const cur = find(params.id)
      const row = aliases.find((x) => x.id === params.aid && x.accountId === params.id)
      if (!row) mockError(404, 'Not found')
      if (cur.id === UNCONFIGURED_ID) mockError(503, NOT_CONFIGURED_MSG)
      if (cur.id === UPSTREAM_DOWN_ID) mockError(503, UPSTREAM_DOWN_MSG)
      aliases = aliases.filter((x) => x.id !== row.id)
      return { deleted: true }
    },
  },
])
