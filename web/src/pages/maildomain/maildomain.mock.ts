import { defineMock, genId, mockError } from '@/framework/request/mock'
import type { Maildomain, MaildomainForm } from './api'

const T = '2025-03-01T10:00:00.000Z'

/**
 * 后端把体检结果以 json.Marshal(items) 存进 check_result（见 internal/modules/maildomain/service.go:172），
 * 所以 mock 也种**同一形状**：裸数组的 JSON 字符串。第 2 行故意留脚手架占位串，
 * 用来验证前端遇到不可解析的历史值时是「显示还没有结果」，而不是崩或瞎猜。
 */
const storedCheck = JSON.stringify([
  { kind: 'MX', host: 'acme.example', expect: '至少一条 MX 记录，如 10 mail.acme.example', found: true, records: ['10 mail.acme.example'], hint: '' },
  { kind: 'SPF', host: 'acme.example', expect: '一条 TXT：v=spf1 …', found: false, records: [], hint: '缺 SPF，收件方容易把本站邮件判成伪造。' },
  { kind: 'DKIM', host: 'mail._domainkey.acme.example', expect: 'TXT：v=DKIM1; k=rsa; p=<公钥>', found: false, records: [], hint: '未查到 DKIM TXT，请在控制台导出公钥后添加。' },
  { kind: 'DMARC', host: '_dmarc.acme.example', expect: 'TXT：v=DMARC1; p=none|quarantine|reject; rua=mailto:…', found: true, records: ['v=DMARC1; p=none; rua=mailto:dmarc@acme.example'], hint: '' },
  { kind: 'MTA-STS', host: '_mta-sts.acme.example', expect: 'TXT：v=STSv1; id=<版本号>', found: false, records: [], hint: '缺 MTA-STS，证书降级时收件方会直接明文续传。' },
  { kind: 'TLSRPT', host: '_smtp._tls.acme.example', expect: 'TXT：v=TLSRPTv1; rua=mailto:…', found: false, records: [], hint: '缺 TLS 报告回收地址。' },
  { kind: 'PTR', host: '198.51.100.9', expect: '反向解析指向发信主机名（如 mail.acme.example）', found: true, records: ['mail.acme.example'], hint: '' },
]);

let items: Maildomain[] = [
  {
    id: '1880000000000000001',
    domain: 'Domain 1',
    dkimSelector: 'Dkim Selector 1',
    checkedAt: '2025-03-01T10:00:00.000Z',
    checkResult: storedCheck,
    remark: 'Remark 1',
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000002',
    domain: 'Domain 2',
    dkimSelector: 'Dkim Selector 2',
    checkedAt: '2025-03-02T10:00:00.000Z',
    checkResult: 'Check Result 2',
    remark: 'Remark 2',
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000003',
    domain: 'Domain 3',
    dkimSelector: 'Dkim Selector 3',
    checkedAt: '2025-03-03T10:00:00.000Z',
    checkResult: 'Check Result 3',
    remark: 'Remark 3',
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000004',
    domain: 'Domain 4',
    dkimSelector: 'Dkim Selector 4',
    checkedAt: '2025-03-04T10:00:00.000Z',
    checkResult: 'Check Result 4',
    remark: 'Remark 4',
    createdAt: T,
    updatedAt: T,
  },
  {
    id: '1880000000000000005',
    domain: 'Domain 5',
    dkimSelector: 'Dkim Selector 5',
    checkedAt: '2025-03-05T10:00:00.000Z',
    checkResult: 'Check Result 5',
    remark: 'Remark 5',
    createdAt: T,
    updatedAt: T,
  },
]

const find = (id: string) => items.find((x) => x.id === id) ?? mockError(404, 'Not found')
const order = (a: Maildomain, b: Maildomain) => b.id.localeCompare(a.id)

// 固定路径必须先于 /:id 注册
defineMock([
  {
    method: 'GET',
    url: '/maildomains',
    handler: ({ query }) => {
      let rows = items.slice()
      const kw = String(query.keyword ?? '').trim().toLowerCase()
      if (kw) rows = rows.filter((x) => x.domain.toLowerCase().includes(kw) || x.dkimSelector.toLowerCase().includes(kw))
      rows.sort(order)
      const page = Number(query.page ?? 1)
      const pageSize = Number(query.pageSize ?? 10)
      return { list: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
    },
  },
  { method: 'GET', url: '/maildomains/:id', handler: ({ params }) => find(params.id) },
  {
    method: 'POST',
    url: '/maildomains',
    handler: ({ body }) => {
      const now = new Date().toISOString()
      const f = body as MaildomainForm
      // 新建行还没体检过：checkedAt / checkResult 只由体检接口写，表单里没有
      const row: Maildomain = { ...f, id: genId(), createdAt: now, updatedAt: now, checkedAt: null, checkResult: '' }
      items = [...items, row]
      return row
    },
  },
  {
    method: 'PUT',
    url: '/maildomains/:id',
    handler: ({ params, body }) => {
      const cur = find(params.id)
      const next: Maildomain = { ...cur, ...(body as MaildomainForm), id: cur.id, updatedAt: new Date().toISOString() }
      items = items.map((x) => (x.id === cur.id ? next : x))
      return next
    },
  },
  {
    method: 'DELETE',
    url: '/maildomains/:id',
    handler: ({ params }) => {
      items = items.filter((x) => x.id !== params.id)
      return null
    },
  },
  {
    method: 'DELETE',
    url: '/maildomains',
    handler: ({ query }) => {
      const ids = String(query.ids ?? '').split(',')
      items = items.filter((x) => !ids.includes(x.id))
      return null
    },
  },
])
