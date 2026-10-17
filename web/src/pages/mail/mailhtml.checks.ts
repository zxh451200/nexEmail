/**
 * MailHtmlView 的自检清单。
 *
 * 说明（诚实交代）：本项目没装 Vitest（web/package.json 的 devDependencies 里没有 vitest，
 * 而任务禁止我新增依赖），框架自己的单测用的是 `node --test`（见 web/src/framework/router/merge.test.ts）。
 * 但 DOMPurify + DOMParser 必须在有 DOM 的浏览器里跑，node --test 环境没有 document，
 * 所以这里的用例写成**可在浏览器里点亮的清单**：
 *   开发模式下访问 `/#/mail/selfcheck`（route.tsx 中 hidden 的自检路由）即可逐条看通过/失败。
 * 将来接入 vitest + jsdom 时，把 `MAIL_HTML_CHECKS` 直接 map 成 it() 就行，用例本身不用改。
 */
import type { SanitizedMailHtml } from './mailHtml'
import { sanitizeMailHtml } from './mailHtml'

export interface MailHtmlCheck {
  name: string
  /** 用例说明，展示给用户看 */
  detail: string
  run: () => boolean
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
}

function has(root: Document, selector: string): boolean {
  return root.querySelector(selector) !== null
}

function first(root: Document, selector: string): Element | null {
  return root.querySelector(selector)
}

export const MAIL_HTML_CHECKS: MailHtmlCheck[] = [
  {
    name: 'img onerror 事件属性被剥掉',
    detail: '<img src=x onerror=alert(1)> → 输出不含 onerror，且不加载 src',
    run: () => {
      const out = sanitizeMailHtml('<img src=x onerror="alert(document.cookie)">')
      const doc = parse(out.html)
      const img = first(doc, 'img')
      return !out.html.toLowerCase().includes('onerror') && !!img && !img.hasAttribute('onerror') && !img.hasAttribute('src')
    },
  },
  {
    name: 'javascript: 链接被剥掉',
    detail: '<a href="javascript:alert(1)"> 与大小写/空白变体都要丢掉 href',
    run: () => {
      const variants = [
        '<a href="javascript:alert(1)">x</a>',
        '<a href="JaVaScRiPt:alert(1)">x</a>',
        '<a href="java\tscript:alert(1)">x</a>',
        '<a href="vbscript:msgbox(1)">x</a>',
        '<a href="data:text/html,<script>alert(1)</script>">x</a>',
      ]
      return variants.every((v) => {
        const out = sanitizeMailHtml(v)
        const a = first(parse(out.html), 'a')
        return !out.html.toLowerCase().includes('javascript:') && !a?.hasAttribute('href')
      })
    },
  },
  {
    name: '嵌套 iframe 被丢弃',
    detail: '<iframe src="https://evil"> 与 <iframe srcdoc> 都不允许出现',
    run: () => {
      const a = sanitizeMailHtml('<div><iframe src="https://evil.example/x"></iframe><p>hi</p></div>')
      const b = sanitizeMailHtml('<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>')
      return !has(parse(a.html), 'iframe') && !has(parse(b.html), 'iframe') && a.html.includes('hi')
    },
  },
  {
    name: '<style> 标签与 style 覆盖被丢弃',
    detail: '<style>body{background:url(...)} 整块丢掉；style 属性只留排版白名单',
    run: () => {
      const out = sanitizeMailHtml(
        '<style>body{background:url(https://evil/x.png)}</style>' +
          '<div style="background:url(javascript:alert(1));color:red">a</div>' +
          '<div style="position:fixed;inset:0;opacity:0">b</div>',
      )
      const doc = parse(out.html)
      const divs = Array.from(doc.querySelectorAll('div'))
      return (
        !has(doc, 'style') &&
        !out.html.toLowerCase().includes('url(') &&
        !out.html.toLowerCase().includes('javascript:') &&
        (divs[0]?.getAttribute('style') ?? '').includes('color: red') &&
        !(divs[0]?.getAttribute('style') ?? '').includes('background') &&
        // position/inset/opacity 不在白名单里
        !(divs[1]?.getAttribute('style') ?? '')
      )
    },
  },
  {
    name: '远程图片默认拦截',
    detail: 'http(s) 图片默认不加载；显式放行时才保留 src 且带 referrerpolicy=no-referrer',
    run: () => {
      const html = '<p>x</p><img src="https://track.example/open.png?s=1" alt="px">'
      const blocked = sanitizeMailHtml(html)
      const img = first(parse(blocked.html), 'img')
      const blockOk =
        blocked.blockedRemote >= 1 &&
        !!img &&
        !img.hasAttribute('src') &&
        img.getAttribute('data-mail-blocked') === 'remote'
      const shown = sanitizeMailHtml(html, { loadRemoteImages: true })
      const shownImg = first(parse(shown.html), 'img')
      const showOk =
        shown.blockedRemote === 0 &&
        shown.remoteTotal >= 1 &&
        shownImg?.getAttribute('src') === 'https://track.example/open.png?s=1' &&
        shownImg?.getAttribute('referrerpolicy') === 'no-referrer'
      return blockOk && showOk
    },
  },
  {
    name: 'srcset 不能绕过图片拦截',
    detail: '<img srcset="https://evil/1x.png 1x"> 的 srcset 属性不在白名单，会被丢',
    run: () => {
      const out = sanitizeMailHtml('<img src="https://evil/1.png" srcset="https://evil/2.png 2x" data-evil="1">')
      const img = first(parse(out.html), 'img')
      return !img?.hasAttribute('srcset') && !img?.hasAttribute('data-evil') && out.blockedRemote >= 1
    },
  },
  {
    name: '表单 / base / meta refresh 被丢弃',
    detail: '<form action>、<base href>、<meta http-equiv=refresh> 都不该活下来',
    run: () => {
      const out = sanitizeMailHtml(
        '<base href="https://evil.example/"><form action="/steal"><input name=a></form>' +
          '<meta http-equiv="refresh" content="0;url=https://evil">提交',
      )
      const doc = parse(out.html)
      return (
        !has(doc, 'form') &&
        !has(doc, 'input') &&
        !has(doc, 'base') &&
        !has(doc, 'meta') &&
        out.html.includes('提交')
      )
    },
  },
  {
    name: 'svg / object / embed 被丢弃',
    detail: '<svg><script>、<object>、<embed> 全部丢弃，但保留周围文本',
    run: () => {
      const out = sanitizeMailHtml('a<svg><script>alert(1)</script></svg>b<object data="x"></object>c<embed src="y">d')
      const doc = parse(out.html)
      return !has(doc, 'svg') && !has(doc, 'object') && !has(doc, 'embed') && !doc.body.innerHTML.toLowerCase().includes('alert')
    },
  },
  {
    name: 'cid: 内联图只在给出代理地址时加载',
    detail: 'resolveCid 返回代理地址才替换 src；没给地址就拦截',
    run: () => {
      const html = '<img src="cid:abc123@example">'
      const noResolver = sanitizeMailHtml(html)
      const withResolver = sanitizeMailHtml(html, { resolveCid: () => '/api/v1/mail/blob/acct1/blob1/image_png/inline.png' })
      return (
        noResolver.blockedRemote >= 1 &&
        !first(parse(noResolver.html), 'img')?.hasAttribute('src') &&
        (withResolver.html.includes('/api/v1/mail/blob/') || withResolver.html.includes('%2F')) &&
        withResolver.blockedRemote === 0
      )
    },
  },
  {
    name: '外链强制 target=_blank + rel=noopener noreferrer',
    detail: '允许 http/https/mailto/tel，并补 rel / referrerpolicy / target',
    run: () => {
      const out = sanitizeMailHtml(
        '<a href="https://ok.example/p">p</a><a href="mailto:a@b.com">m</a>' +
          '<a href="tel:+1">t</a><a href="https://ok.example/q" target="_top">q</a>',
      )
      const as = Array.from(parse(out.html).querySelectorAll('a'))
      const withHref = as.filter((a) => a.hasAttribute('href'))
      return (
        withHref.length === 4 &&
        withHref.every((a) => a.getAttribute('target') === '_blank') &&
        withHref.every((a) => (a.getAttribute('rel') ?? '').includes('noopener')) &&
        withHref.every((a) => a.getAttribute('referrerpolicy') === 'no-referrer')
      )
    },
  },
]

/** 供自检页调用：跑一遍并返回结果 */
export function runMailHtmlChecks(): Array<{ name: string; detail: string; passed: boolean; error?: string }> {
  return MAIL_HTML_CHECKS.map((c) => {
    try {
      return { name: c.name, detail: c.detail, passed: c.run() }
    } catch (e) {
      return { name: c.name, detail: c.detail, passed: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

export type { SanitizedMailHtml }
