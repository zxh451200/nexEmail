/**
 * 体检结果的读取侧（纯函数，可被 node --test 跑到）。
 *
 * 这里只解析后端落库的体检项，不持有任何拒绝文案：本页的拒绝（error.bad_request、
 * error.not_found、error.domain_invalid_check …）与 mailaccount 共用同一份 key 镜像
 * （../mailaccount/contract.ts 的 KEY_MESSAGES），文本按 Accept-Language 现取，
 * 由 contract.test.ts 的 parity 闸对着 config/locales/*.yaml 与后端源码当场核对。
 *
 * 唯一权威是 internal/mail/dnscheck/check.go：后端把 `json.Marshal([]dnscheck.Item)` 原样存进
 * maildomain.check_result，所以落库的一定是**裸数组**，元素只有
 * `{kind, host, expect, found(bool), records(string[]，可能为 null), hint}` 这六个键；
 * 项数与顺序也固定是 MX / SPF / DKIM / DMARC / MTA-STS / TLSRPT / PTR 七项。
 * 这里不认第二种形状（旧界面那套 {name, source, expected, received, pass} 后端从来没发过）。
 */

export interface MaildomainCheckItem {
  kind: string
  host: string
  expect: string
  /** 后端是 bool：查到且基本合规。没有 pass 这个字段。 */
  found: boolean
  /** sortUniq 在没查到任何记录时返回 nil → JSON 里是 null，不是空数组。 */
  records: string[] | null
  hint: string
}

/** check.go:84 run() 里的固定七项与顺序。界面按后端给的顺序渲染，不重排。 */
export const DNS_CHECK_KINDS = ['MX', 'SPF', 'DKIM', 'DMARC', 'MTA-STS', 'TLSRPT', 'PTR'] as const

/**
 * 记录类型是协议名，不翻译。只有这七个是后端可能回的：
 * 以前这张表里还挂着 DANE/TLSA、SMTP、IMAP —— dnscheck 根本没有那几项，
 * 挂着它们只会让人以为体检会检出那些东西。未知 kind 一律原样显示。
 */
const KIND_LABEL: Record<string, string> = {
  MX: 'MX',
  SPF: 'SPF',
  DKIM: 'DKIM',
  DMARC: 'DMARC',
  'MTA-STS': 'MTA-STS',
  TLSRPT: 'TLS-RPT',
  PTR: 'PTR',
}

export function kindLabel(kind: string): string {
  const k = String(kind ?? '')
  return KIND_LABEL[k] ?? k
}

function isItem(v: unknown): v is MaildomainCheckItem {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o.kind === 'string' && typeof o.found === 'boolean'
}

/**
 * 解析落库的 check_result。
 * 返回 null 表示「没有可读的结果」（空串、脚手架占位串、残缺 JSON、非数组、元素缺 kind/found）——
 * 调用方要显示「还没有体检结果」，绝不猜。
 */
export function parseStoredCheckResult(raw: string | null | undefined): MaildomainCheckItem[] | null {
  const s = String(raw ?? '').trim()
  if (s === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(s)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null // 后端存的是裸数组，{items:[…]} 那种包装不存在
  if (!parsed.every(isItem)) return null
  return parsed as MaildomainCheckItem[]
}

/** 单项是否通过：只看后端的 found，缺失/不一致一律算不通过。 */
export function checkItemPassed(item: MaildomainCheckItem): boolean {
  return item.found === true
}

/** 实际查到的记录；records 可能是 null（一条都没查到时）。 */
export function checkItemRecords(item: MaildomainCheckItem): string[] {
  return Array.isArray(item.records) ? item.records.filter((x) => typeof x === 'string' && x.trim() !== '') : []
}

export interface CheckSummary {
  total: number
  passed: number
  missing: number
  passRate: number
}

/** 统计口径与 dnscheck.Summary 一致：Found=false 就进 missing。 */
export function summarizeCheckItems(items: MaildomainCheckItem[]): CheckSummary {
  const total = items.length
  const passed = items.filter(checkItemPassed).length
  return {
    total,
    passed,
    missing: total - passed,
    passRate: total > 0 ? Math.round((passed / total) * 100) : 0,
  }
}
