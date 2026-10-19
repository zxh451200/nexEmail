import { defineMock, genId, mockError } from '@/framework/request/mock'
import type {
  IssuedPassword,
  Mailaccount,
  MailaccountAlias,
  MailaccountPassword,
  ProvisionResult,
} from './api'
import {
  ALIAS_TAKEN_PROBLEM,
  ALREADY_PROVISIONED_PROBLEM,
  BAD_REQUEST_PROBLEM,
  NOT_CONFIGURED_PROBLEM,
  NOT_FOUND_PROBLEM,
  PROVISION_NO_DOMAIN_PROBLEM,
  REVOKE_DENIED_PROBLEM,
  type BackendProblem,
  aliasProblem,
  domainOf,
  formatMessage,
  mailboxPassword,
  normalizeForm,
  orDefaultLabel,
  parseQueryId,
  parseSnowflake,
  passwordIssueProblem,
  upstreamProblem,
} from './contract'

/**
 * 这份 mock 是 internal/modules/mailaccount 的第二份契约实现：
 * 路径/方法对齐 module.go 的 Register，参数与响应字段对齐 dto.go + handler.go，
 * 拒绝的口径（400 / 404 / 409 / 503）与 **i18n key** 对齐 service.go / password.go / alias.go / provision.go / gateway.go。
 * 判定一律走 ./contract.ts，不要在这里另写一套规则，也不要在这里写死句子。
 */

/**
 * 后端按 Accept-Language 本地化每条拒绝（core/i18n/i18n.go 的 T，非 en 走默认语言）。
 * mock adapter 只把 Authorization 头交给 handler（framework/request/mock.ts，框架区不可改），
 * 所以这里读同一个来源：framework/request/http.ts 就是用 nex-lang 去设那个头的。
 */
function problem(p: BackendProblem): never {
  mockError(p.code, formatMessage(p.key, localStorage.getItem('nex-lang') ?? '', p.args ?? []))
}

const T = '2025-03-01T10:00:00.000Z'

/**
 * 开通后由 provision.go:160 写回的三列 + last_sync_at。
 * 实测：普通账号的管理对象 id 就是它的 JMAP accountId，而且很短（真机见过 "b"、"d"），
 * 不是邮箱名前缀那种长串——界面不展示它们，但别再演成「prin-alice」这种后端不可能给的值。
 */
const provisionPatch = (seq: string) => ({
  stalwartDomainId: `dom-${seq}`,
  stalwartAccountId: `a${seq}`,
  provisioned: true,
  lastSyncAt: new Date().toISOString(),
})

let items: Mailaccount[] = [
  {
    id: '1880000000000000001',
    email: 'alice@mail.example.com',
    userId: '1870000000000000101',
    displayName: 'Alice Zhang',
    quotaMb: 1024,
    status: 'enabled',
    lastSyncAt: '2025-03-01T10:00:00.000Z',
    stalwartAccountId: 'a7',
    stalwartDomainId: 'dom-3',
    provisioned: true,
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000002',
    email: 'bob@mail.example.com',
    // 后端 View.userId 是 idgen.ID，未关联用户时序列化为 "0"，不是空串
    userId: '0',
    displayName: 'Bob Li',
    quotaMb: 2048,
    status: 'enabled',
    lastSyncAt: '2025-03-02T10:00:00.000Z',
    stalwartAccountId: 'a8',
    stalwartDomainId: 'dom-3',
    provisioned: true,
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000003',
    email: 'carol@mail.example.com',
    userId: '0',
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
    userId: '0',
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
  // 「邮件服务未配置」：真实环境是缺 NEXADMIN_MAIL_URL / 管理面凭据，
  // mock 没有配置可言，用固定 id 触发 503，方便把抽屉里的错误态点通。
  {
    id: '1880000000000000005',
    email: 'eve@mail.example.com',
    userId: '0',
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
  // 已开通、但每次推上游都失败：用来演示「先推上游成功才改本地台账」的 503 分支。
  // 注意状态变更那条：本地那行**会**先写进去，再回 503（service.go:155 就是这个顺序），
  // mock 照演，别演成「失败就什么都没改」。
  {
    id: '1880000000000000006',
    email: 'zoe@mail.example.com',
    userId: '0',
    displayName: 'Zoe Sun',
    quotaMb: 1024,
    status: 'enabled',
    lastSyncAt: '2025-03-01T10:00:00.000Z',
    stalwartAccountId: 'a9',
    stalwartDomainId: 'dom-3',
    provisioned: true,
    createdAt: T,
    updatedAt: T,
  },
]

const UNCONFIGURED_ID = '1880000000000000005'
const UPSTREAM_DOWN_ID = '1880000000000000006'
const UPSTREAM_DOWN_PROBLEM = upstreamProblem('Put User/set credentials：上游无响应（管理面请求超时）')

/**
 * 口令台账：account id → 行。行里绝不放明文（明文只在轮换响应里出现一次）。
 * 实测语义（Stalwart 0.16.26 社区版）：每个账号在上游**只有一把 Password 凭据**，
 * credentials 是整 map 替换，所以台账里同一账号最多一行的 revoked 为 false，
 * 写新口令时旧行必须一起失效（password.go:89）。
 *
 * lastUsedAt 一律是 null：credential.go:153 的 touchUsed 只写 mailaccount.last_used_at，
 * 没有任何地方写 mail_app_password.last_used_at，而 View 又不暴露账号上的那一列。
 * 以前这里种了个时间戳，界面就跟着显示「最近使用」——真机上这一栏永远是「从未使用」。
 */
let passwords: MailaccountPassword[] = [
  {
    id: '1881000000000000001',
    accountId: '1880000000000000001',
    label: '2026-10 轮换，交给本人',
    appPasswordId: '',
    revoked: false,
    lastUsedAt: null,
    createdAt: '2025-03-01T10:00:00.000Z',
    updatedAt: '2025-03-01T10:00:00.000Z',
  },
  {
    id: '1881000000000000002',
    accountId: '1880000000000000001',
    label: '开通时的第一把（已失效）',
    appPasswordId: '',
    revoked: true,
    lastUsedAt: null,
    createdAt: '2025-02-01T10:00:00.000Z',
    updatedAt: '2025-03-01T10:00:00.000Z',
  },
]

const find = (id: string) => items.find((x) => x.id === id) ?? problem(NOT_FOUND_PROBLEM)

/** 路径上的 :id / :pid / :aid 都过 paramID：不合法是 400，不是 404（handler.go:18）。 */
const pathId = (raw: string) => {
  const id = parseSnowflake(raw)
  if (id === null) problem(BAD_REQUEST_PROBLEM)
  return id
}

/** 与后端 Order("id DESC") 同序（雪花 ID 定长，字符串比较等价于数值倒序）。 */
const order = (a: Mailaccount, b: Mailaccount) => b.id.localeCompare(a.id)

/**
 * 别名台账：本地行带 accountId（AliasView 只有 {id, alias}，所以 accountId 不出现在响应里）。
 * 上游是整数组替换，这里的台账就是「推上去的那一份」。
 */
type AliasRow = MailaccountAlias & { accountId: string }

let aliases: AliasRow[] = [
  { id: '1882000000000000001', accountId: '1880000000000000001', alias: 'support@mail.example.com' },
  { id: '1882000000000000002', accountId: '1880000000000000001', alias: 'alice.zhang@mail.example.com' },
  // 上游故障账号也留一条，方便看到删除同样会被 503 挡住
  { id: '1882000000000000003', accountId: UPSTREAM_DOWN_ID, alias: 'sales@mail.example.com' },
]

// 固定路径必须先于 /:id 注册
defineMock([
  {
    method: 'GET',
    url: '/mailaccounts',
    handler: ({ query }) => {
      let rows = items.slice()
      // handler.go:39 只认 keyword / userId / page / pageSize 这几个参数，其余一律当没看见
      const kw = String(query.keyword ?? '').trim()
      if (kw) {
        const k = kw.toLowerCase()
        rows = rows.filter((x) => x.email.toLowerCase().includes(k) || x.displayName.toLowerCase().includes(k) || x.status.toLowerCase().includes(k))
      }
      // handler.go:39 的 userId 走 idgen.Parse（**不是** paramID）：0 与负数都合法，
      // ?userId=0 查的就是「没关联用户」的那几行，别演成 400。
      if (query.userId !== undefined && query.userId !== '') {
        const uid = parseQueryId(query.userId)
        if (uid === null) problem(BAD_REQUEST_PROBLEM) // idgen.Parse 失败 → 400
        rows = rows.filter((x) => x.userId === uid)
      }
      rows.sort(order)
      // response.ParsePage：page<1 → 1，pageSize<1 → 10，上限 200
      const page = Math.max(1, Number(query.page ?? 1) || 1)
      const rawSize = Number(query.pageSize ?? 10) || 10
      const pageSize = Math.min(200, Math.max(1, rawSize))
      return { list: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
    },
  },
  {
    method: 'POST',
    url: '/mailaccounts',
    handler: ({ body }) => {
      const r = normalizeForm(body)
      if (r.code) problem({ code: r.code, key: r.key ?? BAD_REQUEST_PROBLEM.key })
      const f = r.form as NonNullable<typeof r.form>
      const now = new Date().toISOString()
      // 响应只可能带 View 的那 11 个字段：凭据列与 Stalwart 侧状态都不由表单控制（service.go:64）
      const row: Mailaccount = {
        id: genId(),
        email: f.email,
        userId: f.userId,
        displayName: f.displayName,
        quotaMb: f.quotaMb,
        status: f.status,
        lastSyncAt: f.lastSyncAt,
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
      // DeleteBatch：handler.go:106 先 split(',')，逐个 Parse，有一个不合法就 400；空列表也 400
      const raw = String(query.ids ?? '').split(',').filter((x) => x.trim() !== '')
      const ids: string[] = []
      for (const s of raw) {
        const id = parseQueryId(s) // 批量删除走 idgen.Parse 口径：0 与负数合法
        if (id === null) problem(BAD_REQUEST_PROBLEM)
        ids.push(id)
      }
      if (ids.length === 0) problem(BAD_REQUEST_PROBLEM)
      items = items.filter((x) => !ids.includes(x.id))
      passwords = passwords.filter((x) => !ids.includes(x.accountId))
      aliases = aliases.filter((x) => !ids.includes(x.accountId))
      return null
    },
  },
  { method: 'GET', url: '/mailaccounts/:id', handler: ({ params }) => find(pathId(params.id)) },
  {
    method: 'PUT',
    url: '/mailaccounts/:id',
    handler: ({ params, body }) => {
      const cur = find(pathId(params.id))
      const r = normalizeForm(body)
      if (r.code) problem({ code: r.code, key: r.key ?? BAD_REQUEST_PROBLEM.key })
      const f = r.form as NonNullable<typeof r.form>
      // 与后端一致：PUT 收的是整份 Form（email 是 binding:"required"），
      // 只发 {status} 这种补丁式请求真机上是 400，别在 mock 里演成成功。
      const next: Mailaccount = { ...cur, ...f, id: cur.id, updatedAt: new Date().toISOString() }
      // 后端比的是**原始字符串**（service.go:155 prevStatus != m.Status），
      // 所以 enabled→ENABLED 这种「同一个意思」的改写同样会去推上游。
      const statusChanged = cur.status !== next.status
      items = items.map((x) => (x.id === cur.id ? next : x))
      if (statusChanged && cur.id === UPSTREAM_DOWN_ID) {
        // service.go:155：本地已经存了，推上游失败才回错——所以行保留新状态，响应仍是 503。
        // 未开通 / 未配置这套部署里 pushPrincipal 直接 errNotProvisioned → 静默成功（isNotProvisioned 吞掉）。
        problem(UPSTREAM_DOWN_PROBLEM)
      }
      return next
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id',
    handler: ({ params }) => {
      const id = pathId(params.id)
      // Delete 不校验存在性（service.go:172 只发 WHERE id IN），删不存在的 id 也是 200
      items = items.filter((x) => x.id !== id)
      passwords = passwords.filter((x) => x.accountId !== id)
      aliases = aliases.filter((x) => x.accountId !== id)
      return null
    },
  },

  // ---- 开通 ----
  {
    method: 'POST',
    url: '/mailaccounts/:id/provision',
    handler: ({ params }): ProvisionResult => {
      const cur = find(pathId(params.id))
      // 判定顺序照 provision.go：已开通 409 → 缺域名 400 → 网关不可用 503
      if (cur.provisioned) problem(ALREADY_PROVISIONED_PROBLEM)
      if (!domainOf(cur.email)) problem(PROVISION_NO_DOMAIN_PROBLEM)
      if (cur.id === UNCONFIGURED_ID) problem(NOT_CONFIGURED_PROBLEM)
      if (cur.id === UPSTREAM_DOWN_ID) problem(UPSTREAM_DOWN_PROBLEM)
      const now = new Date().toISOString()
      const next: Mailaccount = { ...cur, ...provisionPatch(cur.id.slice(-1)), updatedAt: now }
      items = items.map((x) => (x.id === cur.id ? next : x))
      // 与后端一致：开通**不写** mail_app_password 台账。
      // 口令随创建请求一次性提交、加密进 mailaccount.cred_cipher，
      // 台账只在「重置口令」时才长出第一行（上游不回填 credentialId，所以 appPasswordId 恒空）。
      return { accountId: cur.id, provisioned: true }
    },
  },

  // ---- 邮箱口令（社区版每账号只有一把凭据，台账记的是轮换历史） ----
  {
    method: 'GET',
    url: '/mailaccounts/:id/passwords',
    handler: ({ params }) => {
      const id = pathId(params.id)
      find(id) // 账号不存在时与后端一样 404
      // ListPasswords 返回**全部**行（含 revoked=true 的历史），按 id 倒序；只回未吊销的那条是演童话
      return passwords.filter((x) => x.accountId === id).sort((a, b) => b.id.localeCompare(a.id))
    },
  },
  {
    method: 'POST',
    url: '/mailaccounts/:id/passwords',
    handler: ({ params, body }): IssuedPassword => {
      const cur = find(pathId(params.id))
      // 顺序照 password.go：未开通 409 → 已停用 409 → 网关 503 → expireDays>0 409
      const r = passwordIssueProblem(body, { provisioned: cur.provisioned, status: cur.status })
      if (r) problem(r)
      if (cur.id === UNCONFIGURED_ID) problem(NOT_CONFIGURED_PROBLEM)
      if (cur.id === UPSTREAM_DOWN_ID) problem(UPSTREAM_DOWN_PROBLEM)
      const f = (body ?? {}) as { label?: unknown }
      const now = new Date().toISOString()
      const row: MailaccountPassword = {
        id: genId(),
        accountId: cur.id,
        label: orDefaultLabel(f.label), // 留空 → provision.go:22 的「邮箱口令」
        appPasswordId: '', // 实测：更新凭据的响应不回填 credentialId
        revoked: false,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      }
      // 整 map 替换：新口令生效的同时这个账号原来的那把立刻失效
      passwords = [
        row,
        ...passwords.map((x) => (x.accountId === cur.id && !x.revoked ? { ...x, revoked: true, updatedAt: now } : x)),
      ]
      // 明文只出现在这一个响应里，关掉窗口就再也取不到
      return { ...row, password: mailboxPassword() }
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id/passwords/:pid',
    handler: ({ params }) => {
      const id = pathId(params.id)
      find(id)
      pathId(params.pid) // pid 也要过 paramID：handler.go:179 对不合法的那一段同样回 400
      // 恒 409（password.go:114）：社区版没有可单独吊销的第二把口令。
      // 要停止访问走「重置口令」或「停用邮箱」（停用＝清空上游凭据，邮箱与邮件保留、不删号）。
      problem(REVOKE_DENIED_PROBLEM)
    },
  },

  // ---- 别名：规则全部来自 ./contract（照抄 alias.go） ----
  {
    method: 'GET',
    url: '/mailaccounts/:id/aliases',
    handler: ({ params }) => {
      const id = pathId(params.id)
      find(id) // 账号不存在时与后端一样 404
      // AliasView 只有 {id, alias}：台账里的 accountId 是本地列，后端不会把它发出来
      return aliases
        .filter((x) => x.accountId === id)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((x) => ({ id: x.id, alias: x.alias }))
    },
  },
  {
    method: 'POST',
    url: '/mailaccounts/:id/aliases',
    handler: ({ params, body }): MailaccountAlias => {
      const cur = find(pathId(params.id))
      const raw = (body as { alias?: unknown } | null)?.alias
      const r = aliasProblem(raw, { provisioned: cur.provisioned, primaryEmail: cur.email })
      if (r.code) problem(r)
      const alias = r.alias as string
      // 唯一约束落在 (tenant_id, alias)：整个租户内占用即冲突，不只是本账号
      if (aliases.some((x) => x.alias === alias)) problem(ALIAS_TAKEN_PROBLEM)
      // 先推上游，推失败就不落台账
      if (cur.id === UNCONFIGURED_ID) problem(NOT_CONFIGURED_PROBLEM)
      if (cur.id === UPSTREAM_DOWN_ID) problem(UPSTREAM_DOWN_PROBLEM)
      const row: AliasRow = { id: genId(), accountId: cur.id, alias }
      aliases = [...aliases, row]
      return { id: row.id, alias: row.alias }
    },
  },
  {
    method: 'DELETE',
    url: '/mailaccounts/:id/aliases/:aid',
    handler: ({ params }) => {
      const cur = find(pathId(params.id))
      const aid = pathId(params.aid)
      const row = aliases.find((x) => x.id === aid && x.accountId === cur.id)
      if (!row) problem(NOT_FOUND_PROBLEM) // DeleteAlias 先按 (id, account_id) 取行，取不到就是 404
      if (cur.id === UNCONFIGURED_ID) problem(NOT_CONFIGURED_PROBLEM)
      if (cur.id === UPSTREAM_DOWN_ID) problem(UPSTREAM_DOWN_PROBLEM)
      aliases = aliases.filter((x) => x.id !== row.id)
      return { deleted: true }
    },
  },
])
