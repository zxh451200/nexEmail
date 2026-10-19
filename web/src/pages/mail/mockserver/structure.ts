/**
 * mock 的「服务器侧正文模型」——mail.mock.ts 的结构层，只有纯逻辑与一份可注入的 blob 接口。
 *
 * 存在理由：这份 mock 唯一的价值是**替真服务器说话**（网络面板里看不到它，它说的话就是开发态的
 * 「服务器行为」）。所以这里把 2026-10-19 在**正常模式、完成 bootstrap、有真实邮箱账号**的
 * Stalwart 0.16.26 上实测到的形状原样钉住，包括不合理的那部分：宽容一寸，开发态就少一分
 * 暴露问题的机会——过去两轮「mock 全绿、真机全红」的病根就在这里。
 *
 * 每条都标了出处：
 *  · 【实测】= 那台正常模式实例上直接观察到的返回值/报错文本；
 *  · 【推断】= 真机给了结论没给细节，这里按同一套语义补出的形状；
 *  · 【编造】= 纯粹让 mock 能跑的规则，真机语义一律以真机为准（改动前先当真机不确定）。
 */

export interface StoredBlob {
  bytes: Uint8Array
  type: string
  name: string | null
}

/** 结构层要读写 blob，但状态归 mail.mock.ts 管，这里只拿一把接口 */
export interface BlobStore {
  /** 存一段字节，返回服务器风格的 blobId */
  put(bytes: Uint8Array, type: string, name?: string | null): string
  lookup(blobId: string): StoredBlob | null
}

/** JMAP 的 SetError（对象级失败）在本项目里用到的字段 */
export interface Problem {
  type: string
  description?: string
  properties?: string[]
}

/**
 * 一个部件在 mock 「落库」后的样子。
 * 【实测⑥】叶子部件读回来就是这十个键：
 * `{"partId":"1","blobId":"…","size":19,"name":null,"type":"text/plain","charset":"utf-8",
 *   "disposition":null,"cid":null,"language":null,"location":null}`
 */
export interface StoredPart {
  /** 服务器分配的编号；multipart 容器是 null（【实测⑥】外层 bodyStructure.partId 为 null） */
  partId: string | null
  type: string
  charset: string | null
  name: string | null
  cid: string | null
  disposition: string | null
  language: string | null
  location: string | null
  blobId: string | null
  size: number | null
  subParts: StoredPart[] | null
}

export const isMultipart = (type: string | null | undefined): boolean => /^multipart\//i.test(type ?? '')
const isTextPlain = (type: string | null | undefined): boolean => /^text\/plain/i.test(type ?? '')
const isTextHtml = (type: string | null | undefined): boolean => /^text\/html/i.test(type ?? '')

/** 深度优先摊平所有叶子（叶子 = 非 multipart 部件） */
export function flattenLeaves(structure: StoredPart | null): StoredPart[] {
  if (!structure) return []
  if (!isMultipart(structure.type)) return [structure]
  const out: StoredPart[] = []
  for (const sub of structure.subParts ?? []) out.push(...flattenLeaves(sub))
  return out
}

/**
 * 给部件编号：每个部件按深度优先各占一个号，**容器占号但不回显**（partId=null），叶子回显自己的号。
 * 【实测⑥】`multipart/alternative` + text + html 这种两层结构里，text/plain 是 "1"、text/html 是 "2"；
 * bodies.test.ts 记的「只有一个 html 部件的邮件 partId 是 "0"」也是这一条的自然结果（顶层就是那个叶子，占 0 号）。
 * 【推断】嵌套结构（mixed 里套 alternative）里容器继续占号、叶子顺延 —— 真机没观测过这一种，
 * 但客户端只把 subParts 当附件清单用（ReaderView 的 attachments/inlinePartsOf），编号不参与寻址。
 */
export function numberParts(structure: StoredPart | null): void {
  let next = 0
  const walk = (part: StoredPart): void => {
    const mine = next
    next += 1
    if (isMultipart(part.type)) {
      part.partId = null
      for (const sub of part.subParts ?? []) walk(sub)
      return
    }
    part.partId = String(mine)
  }
  if (structure) walk(structure)
}

/** 读包形状：叶子按实测十字段；容器只把 blobId/size 给 null（【推断】RFC 8621 允许 multipart 不给，subParts 非空即合法） */
export function jsonPart(part: StoredPart): Record<string, unknown> {
  const out: Record<string, unknown> = {
    partId: part.partId,
    blobId: part.blobId,
    size: part.size,
    name: part.name,
    type: part.type,
    charset: part.charset,
    disposition: part.disposition,
    cid: part.cid,
    language: part.language,
    location: part.location,
  }
  if (isMultipart(part.type)) out.subParts = (part.subParts ?? []).map(jsonPart)
  return out
}

/* ------------------------------------------------------------------ */
/* create：把客户端给的 bodyStructure 解释成服务器真正会存下来的东西      */
/* ------------------------------------------------------------------ */

export interface BodyValueMap {
  [partId: string]: { partId?: string; value?: string }
}

export interface BodyOutcome {
  ok: boolean
  /** 顶层容器；没有 bodyStructure 时为 null（一封没部件的信是真的能建出来的） */
  structure: StoredPart | null
  /** 【实测①】bodyStructure 用 `parts:` 写 → 服务器收下但整段忽略，部件表是空的 */
  ignored: boolean
  /** 硬失败时给 notCreated 里那条 SetError */
  problem?: Problem
}

/**
 * 解释 `Email/set.create[别名].bodyStructure`。
 *
 * 钉住的实测条款：
 * ① `parts:`（而不是 `subParts:`）被整段忽略：create 成功、size 有值，部件表却是空的。
 *    mock 必须一样「收下但不捡正文」——帮客户端把正文捡回来就是替服务器说假话。
 * ② `partId` 与 `blobId`/`size`/`charset` **互斥**，同时出现是整条 create 硬失败（不是忽略）：
 *    - +blobId → `Cannot specify both "partId" and "blobId".` / properties `["bodyStructure/blobId"]`
 *    - +size   → `Cannot specify "size" when providing a "partId".` / properties `["bodyStructure/size"]`
 *    - +charset→ 同样被拒（【推断】错误句式照 size 那条补，真机只确认了「会被拒」）
 *    正确写法只有 `{partId, type}`，正文文本走同请求的 `bodyValues`。
 * ③ 附件部件 `{type, blobId, size, name}` 可以；**只有显式 `disposition` 才会出 Content-Disposition**，
 *    只给 name 时读回来 disposition 是 null，而且它不该出现在 `attachments` 里当附件。
 *    引用不存在的 blobId → create 直接被拒（draft.ts 记过这条）。
 */
export function interpretBodyStructure(
  raw: unknown,
  values: BodyValueMap | undefined,
  blobs: BlobStore,
): BodyOutcome {
  if (!raw || typeof raw !== 'object') return { ok: true, structure: null, ignored: false }
  const src = raw as Record<string, unknown>
  const type = String(src.type ?? 'multipart/alternative')

  // 【实测①】`parts:` 是「服务器看不见的字段」：容器照样建出来，children 一个都没有。
  if (src.parts !== undefined && src.subParts === undefined) {
    return { ok: true, structure: container(type, []), ignored: true }
  }

  // 顶层就是单个部件（客户端目前不发这种，真机能收）：整棵结构就是那一个叶子
  if (!isMultipart(type)) {
    const only = interpretChild(src, values, blobs)
    if (!only.ok) return { ok: false, structure: null, ignored: false, problem: only.problem }
    return { ok: true, structure: only.part, ignored: false }
  }

  const children: StoredPart[] = []
  const list = Array.isArray(src.subParts) ? src.subParts : []
  for (const entry of list) {
    const child = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    const got = interpretChild(child, values, blobs)
    if (!got.ok) return { ok: false, structure: null, ignored: false, problem: got.problem }
    if (got.part) children.push(got.part)
  }

  return { ok: true, structure: container(type, children), ignored: false }
}

type ChildOutcome = { ok: true; part: StoredPart | null } | { ok: false; problem: Problem }

/** 单个子部件：容器递归 / 正文叶子（partId + bodyValues）/ 文件叶子（blobId）。实测条款见 interpretBodyStructure */
function interpretChild(child: Record<string, unknown>, values: BodyValueMap | undefined, blobs: BlobStore): ChildOutcome {
  if (Array.isArray(child.subParts) || isMultipart(String(child.type ?? ''))) {
    const nested = interpretBodyStructure(child, values, blobs)
    if (!nested.ok) return { ok: false, problem: nested.problem ?? { type: 'invalidProperties' } }
    return { ok: true, part: nested.structure }
  }

  const type = typeOf(child, 'text/plain')
  const partId = typeof child.partId === 'string' ? child.partId : null
  if (partId !== null) {
    // 【实测②】三个键任一与 partId 同时出现 → 整条 create 硬失败
    if (child.blobId !== undefined) {
      return { ok: false, problem: { type: 'invalidProperties', description: 'Cannot specify both "partId" and "blobId".', properties: ['bodyStructure/blobId'] } }
    }
    if (child.size !== undefined) {
      return { ok: false, problem: { type: 'invalidProperties', description: 'Cannot specify "size" when providing a "partId".', properties: ['bodyStructure/size'] } }
    }
    if (child.charset !== undefined) {
      return { ok: false, problem: { type: 'invalidProperties', description: 'Cannot specify "charset" when providing a "partId".', properties: ['bodyStructure/charset'] } }
    }
    // 正文文本走同请求的 bodyValues【实测②】；查无此键就是**空部件**（真机没观测过这种组合，
    // 【编造】按「不报错、但里面确实没内容」演，客户端拿到的是空正文 + 空 preview）
    return { ok: true, part: textLeaf(type, values?.[partId]?.value ?? '', blobs) }
  }

  const blobId = typeof child.blobId === 'string' ? child.blobId : null
  if (blobId !== null) {
    // 【实测③】附件：blob 必须真的存在，否则整条 create 被拒（draft.ts 记过这条）
    const stored = blobs.lookup(blobId)
    if (!stored) return { ok: false, problem: { type: 'invalidProperties', description: 'Invalid property or value.', properties: ['bodyStructure/blobId'] } }
    return {
      ok: true,
      part: {
        partId: null,
        type,
        charset: null,
        name: child.name === undefined || child.name === null ? null : String(child.name),
        cid: child.cid === undefined || child.cid === null ? null : String(child.cid),
        // 【实测③】只有显式写了 disposition 才有 Content-Disposition；没写就是 null，
        // 并且这条部件不会进 `attachments`（见 projectBodies）。
        disposition: child.disposition === undefined || child.disposition === null ? null : String(child.disposition),
        language: null,
        location: null,
        blobId,
        // 【实测②】客户端报的 size 不算数：读回来的是 blob 自己的字节数
        size: stored.bytes.length,
        subParts: null,
      },
    }
  }

  // 既没 partId 也没 blobId 也不是容器：真机行为未观测，mock 丢掉这个部件（不报错，也不发明内容）
  return { ok: true, part: null }
}

const typeOf = (child: Record<string, unknown>, fallback: string): string =>
  typeof child.type === 'string' && child.type ? child.type : fallback

export function container(type: string, subParts: StoredPart[]): StoredPart {
  return {
    partId: null,
    type,
    charset: null,
    name: null,
    cid: null,
    disposition: null,
    language: null,
    location: null,
    blobId: null,
    size: null,
    subParts,
  }
}

/** 正文叶子：文本存进 blob 存储，读回来的 blobId/size 都是真的【实测⑤⑥】 */
export function textLeaf(type: string, value: string, blobs: BlobStore): StoredPart {
  const bytes = new TextEncoder().encode(value)
  const blobId = blobs.put(bytes, type, null)
  return {
    partId: null,
    type,
    charset: 'utf-8',
    name: null,
    cid: null,
    disposition: null,
    language: null,
    location: null,
    blobId,
    size: bytes.length,
    subParts: null,
  }
}

/** 文件叶子（种子数据用）：字节真的进 blob 存储，download 路由就能把它取出来 */
export function fileLeaf(
  spec: { bytes: Uint8Array; type: string; name: string; cid?: string; disposition?: string | null },
  blobs: BlobStore,
): StoredPart {
  const blobId = blobs.put(spec.bytes, spec.type, spec.name)
  return {
    partId: null,
    type: spec.type,
    charset: null,
    name: spec.name,
    cid: spec.cid ?? null,
    disposition: spec.disposition ?? null,
    language: null,
    location: null,
    blobId,
    size: spec.bytes.length,
    subParts: null,
  }
}

/* ------------------------------------------------------------------ */
/* 读回：把落库的部件树投映成 Email/get 的三个数组属性                    */
/* ------------------------------------------------------------------ */

export interface BodyProjection {
  textBody: StoredPart[]
  htmlBody: StoredPart[]
  attachments: StoredPart[]
}

/**
 * 【实测⑦】只有一个 text/html 叶子部件的邮件，服务器把**同一个部件**同时放进 textBody 和 htmlBody
 * （两边 partId 相同）。客户端 bodies.ts 靠这个形状 + 按 MIME 类型筛部件，才不会把整段 HTML
 * 当纯文本塞进引用块，所以这条必须演出来。
 * 【实测③】`attachments` 只收有 Content-Disposition 的部件；只给 name 的那种进不来。
 */
export function projectBodies(structure: StoredPart | null): BodyProjection {
  const leaves = flattenLeaves(structure)
  const htmlBody = leaves.filter((p) => isTextHtml(p.type))
  const textBody = leaves.filter((p) => isTextPlain(p.type))
  if (textBody.length === 0 && leaves.length === 1 && htmlBody.length === 1) {
    return { textBody: htmlBody, htmlBody, attachments: leaves.filter((p) => p.disposition !== null) }
  }
  return {
    textBody,
    htmlBody,
    attachments: leaves.filter((p) => p.disposition !== null),
  }
}

/* ------------------------------------------------------------------ */
/* 文本读取与 preview                                                   */
/* ------------------------------------------------------------------ */

export function decodeLeafText(part: StoredPart, blobs: BlobStore): string {
  const rec = part.blobId ? blobs.lookup(part.blobId) : null
  if (!rec) return ''
  return new TextDecoder('utf-8', { fatal: false }).decode(rec.bytes)
}

/** 【实测⑧】preview 是真属性：默认属性集里就有它，值是正文前缀纯文本 */
export const PREVIEW_CHARS = 200

/**
 * 由部件树算 preview。
 * 【编造】上限 200 字符、以及「html-only 的信用剥标签后的文字当前缀」这两处细节真机没钉死，
 * 但「值来自正文前缀、是纯文本」这条是【实测⑧】。客户端 snippetFrom 自己会折叠空白并再截一次，
 * 所以这里保留换行不折叠，好让那条折叠逻辑在 mock 下也真的被走到。
 */
export function previewOf(structure: StoredPart | null, blobs: BlobStore): string {
  const leaves = flattenLeaves(structure)
  const plain = leaves.find((p) => isTextPlain(p.type))
  if (plain) return clipChars(decodeLeafText(plain, blobs), PREVIEW_CHARS)
  const html = leaves.find((p) => isTextHtml(p.type))
  if (html) return clipChars(stripTags(decodeLeafText(html, blobs)), PREVIEW_CHARS)
  return ''
}

/** Email/query 的 text/body/subject 过滤要搜正文（真机搜的是正文全文，不是 preview 那截） */
export function bodySearchText(structure: StoredPart | null, blobs: BlobStore): string {
  return flattenLeaves(structure)
    .filter((p) => /^text\//i.test(p.type))
    .map((p) => decodeLeafText(p, blobs))
    .join('\n')
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–', hellip: '…' }

function stripTags(html: string): string {
  const noMarkup = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<[^>]*>/g, ' ')
  return noMarkup.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0) return whole
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    const key = body.toLowerCase()
    return ENTITIES[key] ?? whole
  })
}

function clipChars(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max).join('')
}

/* ------------------------------------------------------------------ */
/* Email.size：报文序列化量级的估算                                      */
/* ------------------------------------------------------------------ */

export interface WireHeaders {
  date: string
  from: string
  to: string
  subject: string
  messageId: string
  boundary: string
}

/** 【实测①】`parts:` 被忽略时真机给的空 multipart 大小区间 */
const OBSERVED_EMPTY_MULTIPART = { min: 309, max: 345 }

/**
 * 估算 `Email.size`（整个 MIME 报文的字节数）。
 * 【编造】算法是 mock 自己的（真机只给过「有值」和 309~345 这个量级）；
 * 空 multipart（正文被忽略）那种情况再把结果收进实测区间，免得客户端拿到一个真机不可能出现的数。
 */
export function wireSize(structure: StoredPart | null, headers: WireHeaders): number {
  const multipart = isMultipart(structure?.type ?? '')
  const head = [
    `Date: ${headers.date}`,
    `From: ${headers.from}`,
    `To: ${headers.to}`,
    `Message-ID: <${headers.messageId}>`,
    `Subject: ${headers.subject}`,
    'MIME-Version: 1.0',
    `Content-Type: ${structure?.type ?? 'text/plain'}${multipart ? `; boundary="${headers.boundary}"` : ''}`,
  ].join('\r\n')
  const bytes = new TextEncoder()
  let total = bytes.encode(`${head}\r\n\r\n`).length
  total += partWireBytes(structure, headers.boundary, bytes)
  if (!structure || flattenLeaves(structure).length === 0) {
    total = Math.max(OBSERVED_EMPTY_MULTIPART.min, Math.min(OBSERVED_EMPTY_MULTIPART.max, total))
  }
  return total
}

function partWireBytes(part: StoredPart | null, boundary: string, bytes: TextEncoder): number {
  if (!part) return 0
  if (!isMultipart(part.type)) {
    const lines = [`Content-Type: ${part.type}${part.charset ? `; charset=${part.charset}` : ''}`]
    // 【实测③】只给 name 时**没有** Content-Disposition：这条估算要跟服务器的真实行为一致，
    // 不能替部件把 disposition 补出来。
    if (part.disposition) lines.push(`Content-Disposition: ${part.disposition}${part.name ? `; filename="${part.name}"` : ''}`)
    if (part.cid) lines.push(`Content-ID: <${part.cid}>`)
    return bytes.encode(`${lines.join('\r\n')}\r\n\r\n`).length + (part.blobId ? part.size ?? 0 : 0)
  }
  let total = 0
  for (const sub of part.subParts ?? []) {
    total += bytes.encode(`\r\n--${boundary}\r\n`).length + partWireBytes(sub, boundary, bytes)
  }
  return total + bytes.encode(`\r\n--${boundary}--\r\n`).length
}
