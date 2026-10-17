/**
 * 邮件 HTML 的清洗与外壳生成（安全关键点，策略比富文本编辑器更保守）。
 *
 * 与 framework 的 components/editor/sanitize.ts 的差异（那个是「自己写的内容」，这里是「陌生人发来的 HTML」）：
 * · 不用 ADD_TAGS 打补丁，改为**完整白名单**：不在名单里的标签一律丢（svg / math 也丢，避免 foreignObject 与 DOM clobbering）。
 * · 丢 iframe / object / embed / form / input / button / base / link / meta[http-equiv] / template / slot / marquee / audio / video。
 * · style 只保留排版类属性的受限值，出现 url( / expression / @import / behavior 直接整条丢弃。
 * · 远程图片（http/https）默认不加载；cid: 内联图片要由调用方给出代理地址才放行。
 * · href 只允许 http/https/mailto/tel/ftp + 纯片段；javascript: / data: / vbscript: 一律剥掉。
 * · 所有 a / img 强制 referrerpolicy=no-referrer；外链强制 rel=noopener noreferrer。
 *
 * 清洗结果只会被塞进 `<iframe sandbox="allow-popups" srcdoc=...>`（无 allow-scripts、无 allow-same-origin），
 * 双重防线：即使清洗有遗漏，脚本也跑不起来、也拿不到本站 origin。
 */
import DOMPurify from 'dompurify'
import type { Id } from './api'

/** 允许出现的标签：只做邮件正文常见排版 */
/** 只允许常见排版标签；不在名单内的一律丢弃 */
const ALLOWED_TAGS = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup', 'dd', 'del',
  'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'hr', 'i', 'ins', 'li', 'mark', 'ol', 'p', 'pre', 'q', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'u', 'ul', 'img',
]

/** 允许出现的属性（src / href 还要再过一遍本文件的方案检查） */
const ALLOWED_ATTR = [
  'href', 'title', 'alt', 'src', 'width', 'height', 'class', 'style', 'dir', 'lang',
  'colspan', 'rowspan', 'align', 'valign', 'border', 'cellpadding', 'cellspacing',
  'color', 'face', 'size', 'hspace', 'vspace',
]

const FORBID_TAGS = [
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'form', 'input', 'button',
  'textarea', 'select', 'option', 'optgroup', 'base', 'link', 'meta', 'applet', 'audio', 'video',
  'source', 'track', 'svg', 'math', 'template', 'slot', 'marquee', 'noscript', 'portal', 'xlink',
]

const FORBID_ATTR = [
  'srcdoc', 'http-equiv', 'content', 'action', 'enctype', 'method', 'formaction', 'background',
  'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'sandbox', 'allow',
  'allowscriptaccess', 'data', 'usemap', 'ping', 'autofocus', 'tabindex', 'is',
]

/** URI 只接受这些协议；注意不含 data: 与 vbscript:。cid: 放行只是为了让它活到 applyPolicy，
 *  由那里的白名单逻辑决定换成代理地址还是删掉 src —— 不在这里放行就等于内联图永远加载不出来。 */
const ALLOWED_URI = /^(?:(?:https?|mailto|tel|ftp|cid):|#)/i

/** style 属性白名单：只保留排版，不接受任何 url() 形式取值 */
const STYLE_PROPS = new Set([
  'color', 'background-color', 'font-family', 'font-size', 'font-style', 'font-weight', 'letter-spacing',
  'line-height', 'text-align', 'text-decoration', 'text-indent', 'text-transform', 'vertical-align',
  'white-space', 'word-break', 'word-spacing', 'overflow-wrap', 'margin', 'margin-top', 'margin-right',
  'margin-bottom', 'margin-left', 'padding', 'padding-top', 'padding-right', 'padding-bottom',
  'padding-left', 'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-collapse', 'border-spacing', 'border-color', 'border-radius', 'list-style', 'list-style-type',
  'max-width', 'min-width', 'width', 'height',
])

const DANGEROUS_STYLE = /url\s*\(|expression|@import|behavior|javascript:|vbscript:|data:/i

const IMG_ALLOW_ATTR = new Set(['src', 'alt', 'title', 'width', 'height', 'class', 'style', 'dir', 'lang'])

export interface MailHtmlPolicy {
  /** 是否加载远程图片（发件人白名单或用户点了「显示图片」时为 true） */
  loadRemoteImages?: boolean
  /** cid: → 本站 blob 代理地址；返回空表示不加载这封内联图 */
  resolveCid?: (cid: string) => string | null
}

export interface SanitizedMailHtml {
  /** 可直接放进 iframe srcdoc 的 body 片段 */
  html: string
  /** 被拦截的远程图片数量（决定要不要出「显示图片」按钮） */
  blockedRemote: number
  /** 原文里存在的远程图片总数 */
  remoteTotal: number
  /** 被剥掉的可疑属性/标签数量级（用于提示「内容已做安全处理」） */
  stripped: number
}

/**
 * 逐条 declaration 过滤：只留排版白名单，取值里出现 url( / expression / @import / behavior /
 * 脚本协议 / data: 就丢掉那一条。
 * 早先的写法是整条 style 一遇 url() 就全丢，那样白名单循环根本轮不到执行，
 * 也会把邮件里正常的字色一起抹掉。
 */
function styleIsSafe(raw: string): string {
  if (!raw) return ''
  // CSS 注释与反斜杠常被用来拆词绕过匹配，先整体拒绝带这两者的声明
  const kept: string[] = []
  for (const chunk of raw.split(';')) {
    const idx = chunk.indexOf(':')
    if (idx < 0) continue
    const prop = chunk.slice(0, idx).trim().toLowerCase()
    const value = chunk.slice(idx + 1).trim()
    if (!value) continue
    if (!STYLE_PROPS.has(prop)) continue
    if (DANGEROUS_STYLE.test(value)) continue
    // 反斜杠与 CSS 注释常被用来拆词绕过上面的匹配
    if (/\\|\/\*|\*\//.test(value)) continue
    if (/[<>]/.test(value)) continue
    kept.push(`${prop}: ${value}`)
  }
  return kept.length > 0 ? kept.join('; ') : ''
}

/** 就地收拾清洗后的 DOM：属性级策略 DOMPurify 管不了那么细，这里自己过一遍 */
function applyPolicy(root: HTMLElement, policy: MailHtmlPolicy): { blockedRemote: number; remoteTotal: number; stripped: number } {
  let blockedRemote = 0
  let remoteTotal = 0
  let stripped = 0

  const elements = Array.from(root.querySelectorAll<HTMLElement>('*'))
  for (const el of elements) {
    // style：白名单过滤，不合法就整条丢
    const style = el.getAttribute('style')
    if (style !== null) {
      const safe = styleIsSafe(style)
      if (safe) el.setAttribute('style', safe)
      else {
        el.removeAttribute('style')
        stripped += 1
      }
    }

    if (el.tagName === 'IMG') {
      remoteTotal += 1
      const src = (el.getAttribute('src') ?? '').trim()
      // 清掉没在图片白名单里的属性（srcset 会让远程图绕过拦截）
      for (const name of Array.from(el.getAttributeNames())) {
        if (!IMG_ALLOW_ATTR.has(name.toLowerCase())) {
          el.removeAttribute(name)
          stripped += 1
        }
      }
      const cid = /^cid:(.+)$/i.exec(src)
      if (cid) {
        const proxied = policy.resolveCid?.(cid[1])
        if (proxied) el.setAttribute('src', proxied)
        else {
          el.removeAttribute('src')
          el.setAttribute('data-mail-blocked', 'cid')
          blockedRemote += 1
        }
      } else if (/^https?:/i.test(src)) {
        if (policy.loadRemoteImages) {
          el.setAttribute('referrerpolicy', 'no-referrer')
          el.setAttribute('loading', 'lazy')
          el.setAttribute('decoding', 'async')
        } else {
          el.removeAttribute('src')
          el.setAttribute('data-mail-blocked', 'remote')
          el.setAttribute('alt', el.getAttribute('alt') ?? '')
          blockedRemote += 1
        }
      } else if (src) {
        // 其它协议（含相对地址）一律不加载
        el.removeAttribute('src')
        el.setAttribute('data-mail-blocked', 'other')
        stripped += 1
      } else {
        el.setAttribute('data-mail-blocked', 'empty')
      }
      continue
    }

    if (el.tagName === 'A') {
      const href = (el.getAttribute('href') ?? '').trim()
      if (!href) {
        // 只有 onclick / javascript: 的空链接：降级成普通文本
        el.removeAttribute('href')
        stripped += 1
      } else if (!ALLOWED_URI.test(href)) {
        el.removeAttribute('href')
        stripped += 1
      } else {
        el.setAttribute('target', '_blank')
        el.setAttribute('rel', 'noopener noreferrer nofollow')
        el.setAttribute('referrerpolicy', 'no-referrer')
      }
      continue
    }

    // 带 src 的非图片标签（iframe 等已在 FORBID_TAGS 里被丢，这里是兜底）
    if (el.hasAttribute('src')) {
      el.removeAttribute('src')
      stripped += 1
    }
  }
  return { blockedRemote, remoteTotal, stripped }
}

/** 统计原文里的远程图片数（不清洗，只用于决定按钮是否出现） */
export function countRemoteImages(html: string): number {
  if (!html) return 0
  const matches = html.match(/<img[^>]+\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//gi)
  return matches?.length ?? 0
}

/**
 * 清洗邮件 HTML。
 * 两步：DOMPurify 白名单粗筛 → DOMParser 二次按策略精修。
 * 解析用的 document 是脱离页面的，不会触发任何资源加载或脚本执行。
 */
export function sanitizeMailHtml(html: string | null | undefined, policy: MailHtmlPolicy = {}): SanitizedMailHtml {
  const source = html ?? ''
  if (!source.trim()) {
    return { html: '', blockedRemote: 0, remoteTotal: 0, stripped: 0 }
  }
  const clean = DOMPurify.sanitize(source, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    KEEP_CONTENT: true,
    RETURN_TRUSTED_TYPE: false,
    SANITIZE_DOM: true,
  })
  const doc = new DOMParser().parseFromString(`<body>${clean}</body>`, 'text/html')
  const body = doc.body
  const stats = applyPolicy(body, policy)
  return {
    html: body.innerHTML,
    blockedRemote: stats.blockedRemote,
    remoteTotal: Math.max(stats.remoteTotal, countRemoteImages(source)),
    stripped: stats.stripped,
  }
}

/** 从宿主页面读取语义 token，注入 iframe 自己的样式（iframe 不继承外部 CSS，也不能写死色值） */
export function themeVarsCss(): string {
  if (typeof window === 'undefined' || !document?.documentElement) return ''
  const cs = getComputedStyle(document.documentElement)
  const pick = (name: string) => cs.getPropertyValue(name).trim()
  const pairs = ['--background', '--foreground', '--muted', '--muted-foreground', '--border', '--primary', '--primary-foreground', '--card', '--card-foreground', '--destructive', '--success']
  const decl = pairs.filter((p) => pick(p)).map((p) => `${p}:${pick(p)}`).join(';')
  return decl ? `:root{${decl}}` : ''
}

/**
 * 生成 iframe 的完整 srcdoc 文档。
 * 这里的 <style> 是**我们自己写的**（不是邮件内容），邮件 HTML 只在 body 里且已经清洗过。
 */
export function buildMailDoc(bodyHtml: string, opts?: { dark?: boolean }): string {
  const vars = themeVarsCss()
  return [
    '<!doctype html>',
    '<html class="',
    opts?.dark ? 'dark' : '',
    '" lang="en">',
    '<head><meta charset="utf-8" />',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob: https: http: cid:; style-src \'unsafe-inline\'; connect-src \'none\'; form-action \'none\'; base-uri \'none\'" />',
    '<base target="_blank" />',
    '<style>',
    vars,
    'html,body{margin:0;padding:0}',
    'body{background:var(--background,transparent);color:var(--foreground,inherit);',
    'font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans SC",sans-serif;',
    'padding:12px 14px;word-break:break-word;overflow-wrap:anywhere}',
    'a{color:var(--primary,inherit);text-decoration:underline}',
    'img{max-width:100%;height:auto}',
    'img[data-mail-blocked]{display:inline-block;min-width:48px;min-height:24px;border:1px dashed var(--border,currentColor);border-radius:6px;background:var(--muted,transparent)}',
    'table{max-width:100%;border-collapse:collapse}',
    'blockquote{margin:0 0 0 8px;padding-inline-start:12px;border-inline-start:3px solid var(--border,currentColor);color:var(--muted-foreground,inherit)}',
    'pre{white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}',
    'h1,h2,h3,h4,h5,h6{line-height:1.3;margin-block:12px 6px}',
    '</style></head><body>',
    bodyHtml,
    '</body></html>',
  ].join('')
}

/* ------------------------------------------------------------------ */
/* 发件人图片白名单（localStorage，纯前端偏好，不参与任何权限判断）        */
/* ------------------------------------------------------------------ */

const ALLOW_KEY = 'nex-mail-img-allow'

export function normalizeEmail(email: Id | null | undefined): string {
  return (email ?? '').trim().toLowerCase()
}

export function emailDomain(email: Id | null | undefined): string {
  const e = normalizeEmail(email)
  const at = e.indexOf('@')
  return at > 0 ? e.slice(at + 1) : ''
}

function readAllowList(): string[] {
  try {
    const raw = localStorage.getItem(ALLOW_KEY)
    const arr = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeAllowList(list: string[]) {
  try {
    localStorage.setItem(ALLOW_KEY, JSON.stringify([...new Set(list)]))
  } catch {
    /* 隐私模式写不进去就算了，不影响功能 */
  }
}

/** 命中规则：完整地址优先，其次同域 */
export function isSenderAllowed(email: Id | null | undefined): boolean {
  const e = normalizeEmail(email)
  if (!e) return false
  const d = emailDomain(e)
  const list = readAllowList()
  return list.includes(e) || (!!d && list.includes(`domain:${d}`))
}

export function allowSender(email: Id | null | undefined, asDomain = false): void {
  const e = normalizeEmail(email)
  if (!e) return
  const list = readAllowList()
  writeAllowList(asDomain ? [...list, `domain:${emailDomain(e)}`] : [...list, e])
}

export function revokeSender(email: Id | null | undefined): void {
  const e = normalizeEmail(email)
  if (!e) return
  const d = emailDomain(e)
  writeAllowList(readAllowList().filter((x) => x !== e && x !== `domain:${d}`))
}

export function listAllowedSenders(): string[] {
  return readAllowList()
}

export function clearAllowedSenders(): void {
  writeAllowList([])
}
