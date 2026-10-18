/**
 * maildomain/checkResult.ts 的自检：读取侧必须只认后端真正写进 check_result 的那一种形状。
 * 运行：cd web && node --test src/pages/maildomain/
 *
 * 盯住的缺陷类别：旧界面自己发明了 {name, source, expected, received, pass} 一套字段，
 * 而 dnscheck.Item 的键是 {kind, host, expect, found, records, hint} —— 真机上这些字段一个都不存在，
 * 于是列表与抽屉全都读空，却没有任何地方报错。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  DNS_CHECK_KINDS,
  checkItemPassed,
  checkItemRecords,
  kindLabel,
  parseStoredCheckResult,
  summarizeCheckItems,
  type MaildomainCheckItem,
} from './checkResult.ts'

const item = (over: Partial<MaildomainCheckItem>): MaildomainCheckItem => ({
  kind: 'MX',
  host: 'acme.example',
  expect: '至少一条 MX 记录',
  found: true,
  records: ['10 mail.acme.example'],
  hint: '',
  ...over,
})

test('只认后端写库的裸数组；脚手架占位串与残缺 JSON 一律当作「还没有结果」', () => {
  assert.equal(parseStoredCheckResult(''), null)
  assert.equal(parseStoredCheckResult(null), null)
  assert.equal(parseStoredCheckResult(undefined), null)
  assert.equal(parseStoredCheckResult('Check Result 2'), null)
  assert.equal(parseStoredCheckResult('[1,2,3]'), null) // 数组但没有 kind/found
  assert.equal(parseStoredCheckResult('{"items":[]}'), null) // 后端存的不是带壳的
  assert.deepEqual(parseStoredCheckResult('[]'), []) // 空数组是合法结果（体检跑了但一项没有）
  const raw = JSON.stringify([item({}), item({ kind: 'SPF', found: false })])
  assert.equal(parseStoredCheckResult(raw)?.length, 2)
})

test('元素缺 kind 或 found 就整份不认，而不是拼出一个 undefined 名字的行', () => {
  assert.equal(parseStoredCheckResult(JSON.stringify([{ name: 'MX record' }])), null)
  assert.equal(parseStoredCheckResult(JSON.stringify([{ kind: 'MX' }])), null) // found 缺失
  assert.equal(parseStoredCheckResult(JSON.stringify([{ kind: 'MX', found: '1' }])), null) // 不是布尔
})

test('records 可能是 null（sortUniq 没查到返回 nil），不能当数组读', () => {
  assert.deepEqual(checkItemRecords(item({ records: null })), [])
  assert.deepEqual(checkItemRecords(item({ records: ['a', '', 'b'] })), ['a', 'b'])
  assert.deepEqual(checkItemRecords(item({ records: [] })), [])
})

test('通过与否只看 found===true', () => {
  assert.equal(checkItemPassed(item({ found: true })), true)
  for (const f of [false, undefined, 'true', 1, 0] as unknown as boolean[]) {
    assert.equal(checkItemPassed(item({ found: f })), false, String(f))
  }
})

test('kind 的取值与顺序就是 check.go run() 里那七项，多余的映射不许留', () => {
  assert.deepEqual([...DNS_CHECK_KINDS], ['MX', 'SPF', 'DKIM', 'DMARC', 'MTA-STS', 'TLSRPT', 'PTR'])
  assert.equal(kindLabel('TLSRPT'), 'TLS-RPT')
  assert.equal(kindLabel('MTA-STS'), 'MTA-STS')
  assert.equal(kindLabel('MX'), 'MX')
  // 未知 kind 原样显示：绝不能显示成表里那些后端根本不会返回的 DANE/TLSA、SMTP、IMAP
  assert.equal(kindLabel('TLSA'), 'TLSA')
  assert.equal(kindLabel(''), '')
})

test('统计口径与 dnscheck.Summary 一致：found=false 全进 missing，空列表不炸', () => {
  const items = [item({}), item({ kind: 'SPF', found: false }), item({ kind: 'DKIM', found: false })]
  assert.deepEqual(summarizeCheckItems(items), { total: 3, passed: 1, missing: 2, passRate: 33 })
  assert.deepEqual(summarizeCheckItems([]), { total: 0, passed: 0, missing: 0, passRate: 0 })
  assert.equal(summarizeCheckItems(items.map((x) => item({ found: true, kind: x.kind }))).passRate, 100)
})

test('两份 locale 的键必须一模一样多（只加中文 = 英文用户看到 key 本身）', () => {
  const flat = (v: unknown, prefix = ''): string[] => {
    if (v && typeof v === 'object') {
      return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => flat(x, prefix ? `${prefix}.${k}` : k))
    }
    return [prefix]
  }
  const read = (lang: string) => {
    const file = new URL(`./locales/${lang}.json`, import.meta.url)
    assert.ok(existsSync(file), `缺少 ${lang}.json`)
    return flat(JSON.parse(readFileSync(file, 'utf8'))).sort()
  }
  const zh = read('zh-CN')
  assert.deepEqual(read('en-US'), zh)
  for (const key of zh) assert.ok(key.startsWith('maildomain.'), `页面 locale 只能放自己的命名空间：${key}`)
})

test('七项与 JSON 键名就是后端源码里的那些：改 dnscheck 必须同步改读取侧', () => {
  const file = new URL('../../../../internal/mail/dnscheck/check.go', import.meta.url)
  assert.ok(existsSync(file), `读不到后端源码：${file.pathname}`)
  const src = readFileSync(file, 'utf8')
  for (const tag of ['json:"kind"', 'json:"host"', 'json:"expect"', 'json:"found"', 'json:"records"', 'json:"hint"']) {
    assert.ok(src.includes(tag), `dnscheck.Item 的键变了：${tag}`)
  }
  for (const kind of DNS_CHECK_KINDS) assert.ok(src.includes(`Kind: "${kind}"`), `后端不再产出 ${kind} 项，镜像要跟着删`)
})
