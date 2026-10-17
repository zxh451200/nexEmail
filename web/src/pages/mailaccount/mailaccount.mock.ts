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

/**
 * 口令台账：account id → 行。行里绝不放明文（明文只在轮换响应里出现一次）。
 * 实测语义（Stalwart 0.16.26 社区版）：每个账号在上游**只有一把 Password 凭据**，
 * credentials 是整 map 替换，所以台账里同一账号**最多一行的 revoked 为 false**，
 * 其余都是历史留痕；写新口令时旧行必须一起失效。
 */
let passwords: MailaccountPassword[] = [
  {
    id: '1881000000000000001',
    accountId: '1880000000000000001',
    label: '当前口令（网页与客户端共用）',
    appPasswordId: '',
    revoked: false,
    lastUsedAt: '2025-03-06T08:30:00.000Z',
    createdAt: '2025-03-01T10:00:00.000Z',
    updatedAt: '2025-03-01T10:00:00.000Z',
  },
  {
    id: '1881000000000000002',
    accountId: '1880000000000000001',
    label: '上一次轮换（旧口令已失效）',
    appPasswordId: '',
    revoked: true,
    lastUsedAt: '2025-02-11T02:00:00.000Z',
    createdAt: '2025-02-01T10:00:00.000Z',
    updatedAt: '2025-02-12T10:00:00.000Z',
  },
  {
    id: '1881000000000000003',
    accountId: '1880000000000000002',
    label: '开通时生成的口令',
    appPasswordId: '',
    revoked: false,
    lastUsedAt: null,
    createdAt: '2025-03-02T10:00:00.000Z',
    updatedAt: '2025-03-02T10:00:00.000Z',
  },
]

const find = (id: string) => items.find((x) => x.id === id) ?? mockError(404, 'Not found')
const order = (a: Mailaccount, b: Mailaccount) => b.id.localeCompare(a.id)

/**
 * 形如 xxxx-xxxx-xxxx-xxxx 的口令（只是 mock 数据）。
 * 社区版没有「应用专用口令」：这把就是邮箱口令本身，网页端与第三方客户端共用它。
 */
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
        mockError(409, '该邮箱已开通；要换凭据请在「口令」里轮换（社区版每个账号只有一把口令，轮换会让所有客户端重新认证）')
      }
      const now = new Date().toISOString()
      const next: Mailaccount = { ...cur, ...provisionPatch(cur.email), updatedAt: now }
      items = items.map((x) => (x.id === cur.id ? next : x))
      // 与后端一致：开通**不写** mail_app_password 台账。
      // 口令是随创建请求一次性提交并加密进 mailaccount.cred_cipher 的，
      // 台账只在「重置口令」时才长出第一行（上游不回填 credentialId，所以 appPasswordId 恒空）。
      return { accountId: cur.id, provisioned: true }
    },
  },

  // ---- 邮箱口令（社区版每账号只有一把凭据，台账记的是轮换/吊销历史） ----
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
      if (!cur.provisioned) mockError(409, '邮箱尚未开通，无法写入口令')
      if (!/^(enabled|active|1|true|正常)$/i.test(cur.status.trim() || 'enabled')) mockError(409, '邮箱已停用，先启用再轮换口令')
      const f = (body ?? {}) as MailaccountPasswordForm
      // 与后端一致：当前版本不接受过期天数（上游支持 credentials.0.expiresAt，但还没接进写凭据的签名）
      if (Number(f.expireDays ?? 0) > 0) {
        mockError(409, '当前版本不支持给邮箱口令设过期时间；口令会一直有效，要失效请重置或停用邮箱')
      }
      const now = new Date().toISOString()
      const row: MailaccountPassword = {
        id: genId(),
        accountId: cur.id,
        label: String(f.label ?? '').trim() || '轮换后的邮箱口令',
        // 实测：更新凭据的响应不回填 credentialId，所以这里与后端一样留空
        appPasswordId: '',
        revoked: false,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      }
      // 整 map 替换：新口令生效的同时，这个账号原来的那把立刻失效
      // （网页端与所有第三方客户端都要用新口令重新认证）。
      passwords = [
        row,
        ...passwords.map((x) => (x.accountId === cur.id && !x.revoked ? { ...x, revoked: true, updatedAt: now } : x)),
      ]
      // 明文只出现在这一个响应里
      return { ...row, password: randomAppPassword() }
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id/passwords/:pid',
    handler: ({ params }) => {
      find(params.id)
      // 与后端一致：社区版每个邮箱只有一把口令，没有可单独吊销的第二把。
      // 要停止访问走「重置口令」或「停用邮箱」（停用＝清空上游凭据，邮箱与邮件保留）。
      mockError(409, '当前邮件服务每个邮箱只支持一把口令，无法单独吊销；要停止访问请重置口令或停用该邮箱')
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
      // 后端唯一索引是 (tenant_id, alias)：整个租户内占用即冲突，不只是本账号
      if (aliases.some((x) => x.alias === alias)) mockError(409, '该别名已被占用')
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
