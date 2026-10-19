import { defineMock, genId, mockError } from '@/framework/request/mock'
import {
  BAD_REQUEST_PROBLEM,
  type BackendProblem,
  NOT_FOUND_PROBLEM,
  domainInvalidCheckProblem,
  formatMessage,
  parseQueryId,
  parseSnowflake,
} from '../mailaccount/contract'
import type { Maildomain, MaildomainForm } from './api'
import type { MaildomainCheckItem } from './checkResult'

/**
 * 这份 mock 是 internal/modules/maildomain + internal/mail/dnscheck 的第二份契约实现。
 * 路径与方法对齐 module.go 的 Register；字段对齐 dto.go 的 View/Form；
 * 体检项的键名、项数与顺序对齐 dnscheck/check.go 的 Item 与 run()。
 *
 * ID 的口径与「拒绝 = 状态码 + i18n key + 按请求语言取文案」这套镜像，两个后台页共用同一份实现
 * （../mailaccount/contract）：路由段走 paramID（0 也算非法 → 400），查询参数与批量 ids 走 idgen.Parse（0 合法）。
 */

/** 出口按 Accept-Language 现取文案；mock adapter 只透传 Authorization，所以语言读 nex-lang（同 http.ts）。 */
function problem(p: BackendProblem): never {
  mockError(p.code, formatMessage(p.key, localStorage.getItem('nex-lang') ?? '', p.args ?? []))
}

/** 与 handler.go:18 paramID 同口径：不合法的 :id 段是 400，不是 404。 */
function pathId(raw: string): string {
  const id = parseSnowflake(raw)
  if (id === null) problem(BAD_REQUEST_PROBLEM)
  return id
}

const T = '2025-03-01T10:00:00.000Z'

let items: Maildomain[] = [
  {
    id: '1880000000000000001',
    domain: 'acme.example',
    // 人工填写优先的那一份（service.go resolveSelector）；留空时后端会从上游 dnsZoneFile 解析在用的 selector
    dkimSelector: 'v1-rsa-20261017',
    checkedAt: '2025-03-01T10:00:00.000Z',
    // 落库形状必须是**裸数组**（dnscheck.Item 六键），解析侧只认这个：
    // 另一个域故意留占位串 "Check Result 2"，用来验证"解析不了就显示没有结果"。
    checkResult: JSON.stringify([
      { kind: 'MX', host: 'acme.example', expect: '至少一条 MX 记录', found: true, records: ['10 mail.acme.example'], hint: '' },
      { kind: 'SPF', host: 'acme.example', expect: '一条 TXT：v=spf1 …', found: false, records: null, hint: '没有 SPF 记录' },
    ]),
    remark: '主收发域，DKIM 由 Stalwart 生成',
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000002',
    domain: 'mail.example.com',
    dkimSelector: '',
    checkedAt: '2025-03-02T10:00:00.000Z',
    checkResult: 'Check Result 2', // 脚手架占位串：读取侧必须判成「没有可读结果」，而不是崩或瞎猜
    remark: '历史域，只做收信',
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000003',
    domain: 'partner.example',
    dkimSelector: '',
    checkedAt: null,
    checkResult: '',
    remark: '',
    createdAt: T,
    updatedAt: T,
  },
]

const find = (id: string) => items.find((x) => x.id === id) ?? problem(NOT_FOUND_PROBLEM)
const order = (a: Maildomain, b: Maildomain) => b.id.localeCompare(a.id)

/** Form 只有这三个字段（dto.go:24）；checkedAt / checkResult 不在表单里，由体检接口写。 */
function normalizeForm(body: unknown): { form?: MaildomainForm; code?: number; key?: string } {
  const f = (body ?? {}) as Record<string, unknown>
  for (const key of ['domain', 'dkimSelector', 'remark']) {
    const v = f[key]
    if (v !== undefined && v !== null && typeof v !== 'string') return { code: 400, key: BAD_REQUEST_PROBLEM.key }
    if (typeof v === 'string' && v.length > 255) return { code: 400, key: BAD_REQUEST_PROBLEM.key } // binding:"max=255"
  }
  const domain = String(f.domain ?? '').trim()
  const dkimSelector = String(f.dkimSelector ?? '').trim()
  const remark = f.remark === undefined || f.remark === null ? '' : String(f.remark)
  if (domain === '') return { code: 400, key: BAD_REQUEST_PROBLEM.key } // binding:"required"
  // service.go:155 apply：domain 与 dkimSelector 只 TrimSpace，**不**小写；remark 原样存
  return { form: { domain, dkimSelector, remark } }
}

/**
 * dnscheck 期望值的原文（check.go）。界面显示的是后端写的句子，
 * 不是前端自造的「MX record / SPF record」那种名字——后端根本没有 name 这个键。
 */
const EXPECT = {
  mx: (d: string) => `至少一条 MX 记录，如 10 mail.${d}`,
  spf: '一条 TXT：v=spf1 …（含 a: / mx: / ip4: / include: 之一）',
  dkim: 'TXT：v=DKIM1; k=rsa; p=<公钥>',
  dmarc: 'TXT：v=DMARC1; p=none|quarantine|reject; rua=mailto:…',
  mtaSts: 'TXT：v=STSv1; id=<YYYYMMDDHHMMSS 版本号>',
  tlsRpt: 'TXT：v=TLSRPTv1; rua=mailto:…',
  ptr: (d: string) => `反向解析指向发信主机名（如 mail.${d}）`,
}

/**
 * mock 没法真去问解析器，就按这张表给**确定**答案：同一个域每次体检结果一致，不掷骰子。
 * 表里没有的域（例如刚新增、还没配 DNS 的）一律「什么都没查到」——那才是真机上最常见的状态。
 */
const PUBLISHED: Record<string, { mx?: string[]; spf?: string[]; dkim?: string[]; dmarc?: string[]; mtaSts?: string[]; tlsrpt?: string[] }> = {
  'acme.example': {
    mx: ['10 mail.acme.example'],
    spf: ['v=spf1 ip4:198.51.100.0/24 -all'],
    dkim: ['v=DKIM1; k=rsa; p=MFwwDQYJKoZ…'],
    dmarc: ['v=DMARC1; p=reject; rua=mailto:dmarc@acme.example'],
    mtaSts: ['v=STSv1; id=20261017093000'],
    tlsrpt: ['v=TLSRPTv1; rua=mailto:tlsrpt@acme.example'],
  },
  'mail.example.com': { mx: ['10 mail.mail.example.com'] },
}

/** dnscheck normalize()（check.go:326）：小写、去首尾 @ 与点、遇到 / 或 : 就截断。 */
function normalizeDomain(raw: string): string {
  const s = raw.toLowerCase().trim()
  const cut = s.replace(/^[@.]+|[@.]+$/g, '')
  const i = cut.search(/[/:]/)
  return i >= 0 ? cut.slice(0, i) : cut
}

/** service.go resolveSelector：人工填的优先；没填且问不到上游（mock 没有管理面）时是空串 → DKIM 项跳过。 */
function resolveSelector(stored: string): string {
  const s = stored.trim()
  if (s === '') return ''
  return s.toLowerCase().replace(/^\.+|\.+$/g, '')
}

/** sortUniq（check.go:366）：去空白、去重、字典序；没有记录时返回 null（Go 是 nil → JSON null）。 */
function sortUniq(inList: string[] | undefined): string[] | null {
  if (!inList || inList.length === 0) return null
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of inList) {
    const s = v.trim()
    if (s === '' || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out.length === 0 ? null : out.sort()
}

/** Go 的 time.Format("20060102150405")：MTA-STS 版本记录里的 id。 */
const stsId = () => new Date().toISOString().replace(/[-:TZ]/g, '').slice(0, 14)

/**
 * 一次体检：七项全跑，顺序与 run() 一致（MX / SPF / DKIM / DMARC / MTA-STS / TLSRPT / PTR）。
 * 响应体是 `{items: […]}`（handler.go:134），**不是** View，也从来没有 name/source/expected/received/pass。
 */
function runCheck(d: Maildomain): MaildomainCheckItem[] {
  const domain = normalizeDomain(d.domain)
  const pub = PUBLISHED[domain] ?? {}
  const selector = resolveSelector(d.dkimSelector)
  const dkimHost = `${selector}._domainkey.${domain}`
  const out: MaildomainCheckItem[] = []

  if (pub.mx) {
    const records = sortUniq(pub.mx)
    out.push({ kind: 'MX', host: domain, expect: EXPECT.mx(domain), found: true, records, hint: `MX 已就位（${(records ?? []).join(', ')}）；确认 mail.${domain} 有对应 A/AAAA 记录` })
  } else {
    out.push({ kind: 'MX', host: domain, expect: EXPECT.mx(domain), found: false, records: null, hint: `缺少 MX 记录：添加 ${domain}. IN MX 10 mail.${domain}.` })
  }

  if (pub.spf) {
    out.push({ kind: 'SPF', host: domain, expect: EXPECT.spf, found: true, records: sortUniq(pub.spf), hint: `SPF 合规：${pub.spf[0]}` })
  } else {
    out.push({ kind: 'SPF', host: domain, expect: EXPECT.spf, found: false, records: null, hint: `缺少 SPF：添加 TXT "${domain}. IN TXT "v=spf1 mx -all""` })
  }

  if (selector === '') {
    out.push({ kind: 'DKIM', host: `._domainkey.${domain}`, expect: EXPECT.dkim, found: false, records: null, hint: '拿不到 DKIM 选择器：「邮箱域名」里没填，也没从邮件服务的 DNS 记录里读到，已跳过 DKIM 检查' })
  } else if (pub.dkim) {
    out.push({ kind: 'DKIM', host: dkimHost, expect: EXPECT.dkim, found: true, records: sortUniq(pub.dkim), hint: `DKIM 公钥已发布；确认选择器 ${selector} 与 Stalwart 侧签名配置一致` })
  } else {
    out.push({ kind: 'DKIM', host: dkimHost, expect: EXPECT.dkim, found: false, records: null, hint: `缺少 DKIM：添加 TXT ${dkimHost} = "v=DKIM1; k=rsa; p=<Stalwart 生成的公钥>"` })
  }

  const dmarcHost = `_dmarc.${domain}`
  if (pub.dmarc) {
    out.push({ kind: 'DMARC', host: dmarcHost, expect: EXPECT.dmarc, found: true, records: sortUniq(pub.dmarc), hint: `DMARC 合规：${pub.dmarc[0]}` })
  } else {
    out.push({ kind: 'DMARC', host: dmarcHost, expect: EXPECT.dmarc, found: false, records: null, hint: `缺少 DMARC：添加 TXT ${dmarcHost} = "v=DMARC1; p=none; rua=mailto:dmarc@${domain}"` })
  }

  const stsHost = `_mta-sts.${domain}`
  if (pub.mtaSts) {
    out.push({ kind: 'MTA-STS', host: stsHost, expect: EXPECT.mtaSts, found: true, records: sortUniq(pub.mtaSts), hint: `MTA-STS 版本记录已发布；确认可用 HTTPS 取到 https://mta-sts.${domain}/.well-known/mta-sts.txt 且 mx: 列出本域 MX` })
  } else {
    out.push({ kind: 'MTA-STS', host: stsHost, expect: EXPECT.mtaSts, found: false, records: null, hint: `缺少 MTA-STS 版本记录：添加 TXT ${stsHost} = "v=STSv1; id=${stsId()}"，并在 https://mta-sts.${domain}/.well-known/mta-sts.txt 发布策略` })
  }

  const rptHost = `_smtp._tls.${domain}`
  if (pub.tlsrpt) {
    out.push({ kind: 'TLSRPT', host: rptHost, expect: EXPECT.tlsRpt, found: true, records: sortUniq(pub.tlsrpt), hint: `TLSRPT 合规：${pub.tlsrpt[0]}` })
  } else {
    out.push({ kind: 'TLSRPT', host: rptHost, expect: EXPECT.tlsRpt, found: false, records: null, hint: `缺少 TLSRPT：添加 TXT ${rptHost} = "v=TLSRPTv1; rua=mailto:tlsrpt@${domain}"` })
  }

  // 这台部署没有 NEXADMIN_MAIL_SERVER_IP，真机在这种配置下给出的就是这条（host 为空串、found=false）
  out.push({
    kind: 'PTR',
    host: '',
    expect: EXPECT.ptr(domain),
    found: false,
    records: null,
    hint: `未提供邮件网关出口 IP，跳过 PTR 校验：确认后按 <IP> 的反向区域添加 PTR 指向 mail.${domain}，并保证正向 A 记录与之一致（FCrDNS）`,
  })

  return out
}

// 第一行的历史结果就用同一套生成逻辑落库，免得种子与「重新体检」给出的答案自相矛盾
items[0].checkResult = JSON.stringify(runCheck(items[0]))

/** mock 侧的固定窗口计数：只为让「连点重新体检」撞到与真机同样的 429（module.go:72 checkLim，5 次/分钟）。 */
const checkHits: number[] = []
/**
 * 限流这条**不走 key**：core/middleware/ratelimit.go:181 用的是
 * `response.New(429, "error.too_many_requests").WithMsg("请求过于频繁，请稍后再试")`，
 * WithMsg 顶掉 i18n ⇒ 后端在任何语言下都回这句中文（框架区，改不了也不该改），
 * 所以镜像照抄这句才叫对上；哪天框架换成 key，这里再跟着走 formatMessage。
 */
const RATE_LIMITED_MSG = '请求过于频繁，请稍后再试'
function throttleCheck(): void {
  const now = Date.now()
  while (checkHits.length && now - checkHits[0] > 60_000) checkHits.shift()
  if (checkHits.length >= 5) mockError(429, RATE_LIMITED_MSG)
  checkHits.push(now)
}

// 固定路径必须先于 /:id 注册
defineMock([
  {
    method: 'GET',
    url: '/maildomains',
    handler: ({ query }) => {
      let rows = items.slice()
      // service.go:176 只 LIKE domain 与 dkim_selector 两列，备注不参与关键字搜索
      const kw = String(query.keyword ?? '').trim().toLowerCase()
      if (kw) rows = rows.filter((x) => x.domain.toLowerCase().includes(kw) || x.dkimSelector.toLowerCase().includes(kw))
      rows.sort(order)
      const page = Math.max(1, Number(query.page ?? 1) || 1)
      const rawSize = Number(query.pageSize ?? 10) || 10
      const pageSize = Math.min(200, Math.max(1, rawSize)) // response.ParsePage 的口径
      return { list: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
    },
  },
  { method: 'GET', url: '/maildomains/:id', handler: ({ params }) => find(pathId(params.id)) },
  {
    method: 'POST',
    url: '/maildomains',
    handler: ({ body }) => {
      const r = normalizeForm(body)
      if (r.code) problem({ code: r.code, key: r.key ?? BAD_REQUEST_PROBLEM.key })
      const now = new Date().toISOString()
      // 新建行还没体检过：checked_at 是 NULL、check_result 是空串（模型零值）
      const row: Maildomain = {
        id: genId(),
        ...(r.form as MaildomainForm),
        createdAt: now,
        updatedAt: now,
        checkedAt: null,
        checkResult: '',
      }
      items = [...items, row]
      return row
    },
  },
  {
    method: 'PUT',
    url: '/maildomains/:id',
    handler: ({ params, body }) => {
      const cur = find(pathId(params.id))
      const r = normalizeForm(body)
      if (r.code) problem({ code: r.code, key: r.key ?? BAD_REQUEST_PROBLEM.key })
      // 表单只可能改这三列；checkedAt / checkResult 由体检接口写，PUT 不会把它们清掉
      const next: Maildomain = { ...cur, ...(r.form as MaildomainForm), id: cur.id, updatedAt: new Date().toISOString() }
      items = items.map((x) => (x.id === cur.id ? next : x))
      return next
    },
  },
  {
    method: 'DELETE',
    url: '/maildomains/:id',
    handler: ({ params }) => {
      const id = pathId(params.id)
      items = items.filter((x) => x.id !== id) // Delete 不校验存在性，删不存在的 id 同样 200
      return null
    },
  },
  {
    method: 'DELETE',
    url: '/maildomains',
    handler: ({ query }) => {
      // DeleteBatch：handler.go:98 先 split(',')，逐段 idgen.Parse（0 合法）→ 有一段不合法就 400 → 空列表也 400
      const raw = String(query.ids ?? '').split(',').filter((x) => x.trim() !== '')
      const ids: string[] = []
      for (const s of raw) {
        const id = parseQueryId(s)
        if (id === null) problem(BAD_REQUEST_PROBLEM)
        ids.push(id)
      }
      if (ids.length === 0) problem(BAD_REQUEST_PROBLEM)
      items = items.filter((x) => !ids.includes(x.id))
      return null
    },
  },

  // ---- DNS 体检：结果落库，响应只有 {items} ----
  {
    method: 'POST',
    url: '/maildomains/:id/check',
    handler: ({ params }) => {
      // 中间件顺序是 Perm → 限流 → 审计 → handler，所以 429 排在 404 之前
      throttleCheck()
      const cur = find(pathId(params.id))
      // service.go:252：normalize() 之后域名为空 → 400，原因进 error.domain_invalid_check 的 %s
      if (normalizeDomain(cur.domain) === '') problem(domainInvalidCheckProblem('dnscheck: 域名为空'))
      const checked = runCheck(cur)
      const now = new Date().toISOString()
      // 后端把 checked_at / check_result 写回该行再返回，所以这里同样两处都要更新
      const next: Maildomain = { ...cur, checkedAt: now, checkResult: JSON.stringify(checked), updatedAt: now }
      items = items.map((x) => (x.id === cur.id ? next : x))
      return { items: checked }
    },
  },
])
