/**
 * 文案 key 与占位符的契约检查。运行：cd web && node --test src/pages/mail/
 *
 * 为什么要这条闸：本目录今天坏过两次「用户屏上看到的是裸 key」——
 * 一次是框架的「设置 > 安全」传了 `count` 而词典只有裸键（i18next 会去找 `<key>_one/_other`），
 * 一次是我自己刚写的 `deliveryRejectedMany` 用 `{{count}}` 却没有复数兄弟键。
 * 这类错误只有把界面上色了才看得见，单测里没人查，所以静态查一遍。
 *
 * 三条断言：
 *  1. 代码里 `t('a.b')` 用到的每个 key，在**合并后的词典**（framework → 用户 src/locales → 本目录）里必须有；
 *  2. 调用点传的每个变量，词典字符串里必须有对应的 `{{变量}}`（拼错占位名＝屏上少一段话）；
 *  3. 传了 `count` 的 key 要按 i18next 实际的解析顺序查（本机实测过，不是猜的）：
 *     它先找 `<key>_one`/`_other`，**都没有才退回裸 key**。所以
 *       - 只要有一个复数兄弟键，en 就必须 `_one` 与 `_other` 齐、zh 至少要有 `_other`（中文只有 other 一档），
 *         只缺一半就是「单数正常、复数上屏裸 key」这种一半能用的缺陷；
 *       - 完全没有兄弟键时，裸 key 必须存在**且含 `{{count}}`**，否则数字会静默消失。
 *     框架的「设置 > 安全」两个下拉坏的是这一条的极端情形：裸键与兄弟键都没有，屏上直接是 key 原文。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..', '..', '..')

function flatten(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, `${prefix}${k}.`))
    else if (typeof v === 'string') out[`${prefix}${k}`] = v
  }
  return out
}

/**
 * 按运行时的合并顺序叠词典（后写的同名键覆盖前面的，与 framework/request 的 i18n 装配一致）：
 * framework/locales → src/locales → 本目录 locales。
 * 只查本目录会误报：`common.search` 这类键本来就住在框架词典里。
 */
function merged(lang: string): Record<string, string> {
  const sources = [
    join(webRoot, 'src', 'framework', 'locales', `${lang}.json`),
    join(webRoot, 'src', 'locales', `${lang}.json`),
    join(here, 'locales', `${lang}.json`),
  ]
  const out: Record<string, string> = {}
  for (const p of sources) {
    if (existsSync(p)) Object.assign(out, flatten(JSON.parse(readFileSync(p, 'utf8'))))
  }
  return out
}

const zh = merged('zh-CN')
const en = merged('en-US')

/**
 * 只认字面量 key 的调用；`t(reasonKey(x))` 这种动态 key 不在本闸的射程内（reasonKey 自己有测试）。
 * key 必须允许驼峰大小写：本目录的键几乎全是 `mail.compose.sentButDraftStays` 这种，
 * 早先写成只认小写时，扫描只抓到一小半调用点，闸看起来"绿"却什么都没管住。
 */
const CALL = /\bt\(\s*'([A-Za-z][\w]*(?:\.[\w]+)+)'\s*(?:,\s*\{([^{}]*)\})?/g

function argNames(objectText: string | undefined): string[] {
  if (!objectText) return []
  const out: string[] = []
  for (const part of objectText.split(',')) {
    const token = part.trim()
    if (!token) continue
    const named = token.match(/^([A-Za-z_][\w]*)\s*:/)
    if (named) out.push(named[1])
    else if (/^[A-Za-z_][\w]*$/.test(token)) out.push(token)
  }
  return out
}

const files = readdirSync(here).filter((f) => /\.tsx?$/.test(f) && !f.includes('.test.') && !f.includes('.mock.'))
const calls: Array<{ file: string; key: string; args: string[] }> = []
for (const f of files) {
  const text = readFileSync(join(here, f), 'utf8')
  for (const m of text.matchAll(CALL)) {
    calls.push({ file: f, key: m[1], args: argNames(m[2]) })
  }
}

test('扫描确实抓到了足够多的调用点（抓不到就是正则坏了，闸等于没跑）', () => {
  // 本目录实测 236 处字面量调用、其中 17 处带参数对象。
  // 这条断言不是装饰：正则一度只认小写键，驼峰键全被漏掉，闸"绿"着却只管住一小半。
  const withArgs = calls.filter((c) => c.args.length > 0).length
  assert.ok(calls.length >= 200, `只扫到 ${calls.length} 处 t('...') 调用，本目录实测有 236 处`)
  assert.ok(withArgs >= 15, `只扫到 ${withArgs} 处带参数的调用（实测 17 处），占位符那几条断言等于没跑`)
  assert.ok(Object.keys(zh).length >= 150, `zh 只解析出 ${Object.keys(zh).length} 个键，词典文件读错了`)
})

test('代码里用到的每个 key 在 zh 与 en 都存在', () => {
  const missing: string[] = []
  for (const c of calls) {
    if (!(c.key in zh)) missing.push(`${c.file}: ${c.key} 只在代码里，zh 词典没有`)
    if (!(c.key in en)) missing.push(`${c.file}: ${c.key} 只在代码里，en 词典没有`)
  }
  assert.deepEqual(missing, [], missing.join('\n'))
})

test('调用点传的变量，词典里必须有同名占位符', () => {
  const bad: string[] = []
  for (const c of calls) {
    for (const name of c.args) {
      if (name === 'count') continue // count 由下一条断言管
      const forLang = (tbl: Record<string, string>, lang: string) => {
        const s = tbl[c.key]
        if (s !== undefined && !s.includes(`{{${name}}}`)) bad.push(`${c.file}: ${c.key}(${lang}) 里没有 {{${name}}}`)
      }
      forLang(zh, 'zh')
      forLang(en, 'en')
    }
  }
  assert.deepEqual(bad, [], bad.join('\n'))
})

test('传 count 的 key 按 i18next 的解析顺序必须查得到东西', () => {
  const bad: string[] = []
  for (const c of calls) {
    if (!c.args.includes('count')) continue
    for (const [lang, tbl] of [['zh-CN', zh], ['en-US', en]] as const) {
      const one = `${c.key}_one` in tbl
      const other = `${c.key}_other` in tbl
      if (one || other) {
        // 只备了一半：另一档走到裸 key 回退，裸 key 常常也不存在 ⇒ 屏上是 key 原文
        if (lang === 'en-US' && !(one && other)) bad.push(`${c.file}: ${c.key} 有复数兄弟键但 en 不齐（_one=${one} _other=${other}）`)
        if (lang === 'zh-CN' && !other) bad.push(`${c.file}: ${c.key} 有复数兄弟键但 zh 缺 _other（中文只有 other 一档）`)
        continue
      }
      const base = tbl[c.key]
      if (base === undefined) bad.push(`${c.file}: ${c.key} 用 count 传数，但 ${lang} 既无 _one/_other 也无裸键`)
      else if (!base.includes('{{count}}')) bad.push(`${c.file}: ${c.key}(${lang}) 收了 count 却不含 {{count}}，数字会静默消失`)
    }
  }
  assert.deepEqual(bad, [], bad.join('\n'))
})

test('本目录两份词典的键集合一致（少一边就是另一种语言上看裸 key）', () => {
  const zhOwn = flatten(JSON.parse(readFileSync(join(here, 'locales/zh-CN.json'), 'utf8')))
  const enOwn = flatten(JSON.parse(readFileSync(join(here, 'locales/en-US.json'), 'utf8')))
  const onlyZh = Object.keys(zhOwn).filter((k) => !(k in enOwn))
  const onlyEn = Object.keys(enOwn).filter((k) => !(k in zhOwn))
  assert.deepEqual(onlyZh, [], `en 缺这些键：${onlyZh.join(', ')}`)
  assert.deepEqual(onlyEn, [], `zh 缺这些键：${onlyEn.join(', ')}`)
  assert.ok(Object.keys(zhOwn).length >= 150, `本目录 zh 只解析出 ${Object.keys(zhOwn).length} 个键`)
})

/* ---------------- 真解析：把调用点交给 i18next 跑一遍 ---------------- */

/**
 * 上面三条都是静态比对，仍然可能漏：i18next 的解析顺序（复数后缀、回退语言）不是简单的键查找。
 * 这条直接把每个带参数的调用交给真的 i18next 解析，要求：
 *  - 结果不等于 key 本身（框架的「设置 > 安全」就是把裸 key 印上了屏）；
 *  - 结果里不留 `{{`（占位符没被喂到值）；
 *  - 每个传入的变量都真的被替换掉（结果里不再出现 `{{变量}}`）。
 * 传的是假值（count=2，其余='ZZZ'），只看解析是否成立，不看文案好不好。
 */
test('带参数的调用交给 i18next 解析，得到的是句子不是 key', async () => {
  const { default: i18next } = await import('i18next')
  const deepMerge = (a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...a }
    for (const [k, v] of Object.entries(b)) {
      out[k] = v && typeof v === 'object' && !Array.isArray(v)
        ? deepMerge((out[k] as Record<string, unknown>) ?? {}, v as Record<string, unknown>)
        : v
    }
    return out
  }
  const nested = (lang: string): Record<string, unknown> => {
    let acc: Record<string, unknown> = {}
    for (const p of [
      join(webRoot, 'src', 'framework', 'locales', `${lang}.json`),
      join(webRoot, 'src', 'locales', `${lang}.json`),
      join(here, 'locales', `${lang}.json`),
    ]) {
      if (existsSync(p)) acc = deepMerge(acc, JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>)
    }
    return acc
  }

  const withArgs = calls.filter((c) => c.args.length > 0)
  assert.ok(withArgs.length >= 15, `只扫到 ${withArgs.length} 处带参数调用，这条等于没跑`)

  const bad: string[] = []
  for (const lang of ['zh-CN', 'en-US'] as const) {
    const inst = i18next.createInstance()
    await new Promise<void>((resolve) => {
      inst.init({ lng: lang, fallbackLng: lang, resources: { [lang]: { translation: nested(lang) } } }, () => resolve())
    })
    for (const c of withArgs) {
      const opts: Record<string, unknown> = {}
      for (const name of c.args) opts[name] = name === 'count' ? 2 : 'ZZZ'
      // t() 的返回类型随重载变化（字符串 / 详细结果 / 对象），这里统一收成字符串再判
      const raw = inst.t(c.key, opts)
      const got = typeof raw === 'string' ? raw : JSON.stringify(raw)
      if (got === c.key) bad.push(`${lang}: ${c.key} 解析出来就是 key 本身（屏上会是裸 key）`)
      else if (got.includes('{{')) bad.push(`${lang}: ${c.key} 还有没替换掉的占位符：${got}`)
      else for (const name of c.args) {
        if (got.includes(`{{${name}}}`)) bad.push(`${lang}: ${c.key} 的 {{${name}}} 没被喂到值`)
      }
    }
  }
  assert.deepEqual(bad, [], bad.join('\n'))
})
