/**
 * 线程建树（纯函数，无 React / 无网络依赖，可用 `node --test` 直接跑）。
 *
 * 为什么要有这个文件：JMAP 的 `Thread/get` 只返回一个按 receivedAt 排序的**扁平** emailId 列表，
 * RFC 8621 故意没有定义线程内部的父子树算法（不同客户端表现不一致是可接受的）。
 * 这里按 `references` / `inReplyTo` 自己聚成线程树，并做一期要求的「单层折叠」：
 * 最新一封展开，其余折叠成一个计数。
 *
 * 三条硬要求：
 * 1) 引用不到父邮件（父邮件没投递进这个邮箱）→ 退化为根，不丢邮件；
 * 2) 环形引用（A 引用 B、B 又引用 A）→ 不死循环，断环后仍能列出全部邮件；
 * 3) 同线程多封 → 只有最新一封展开，其余计入 collapsedCount。
 */

/** 建树只需要的字段，故意收窄，方便单测直接造数据 */
export interface ThreadEmailInput {
  id: string
  threadId?: string | null
  /** Message-ID 解析结果，RFC 8621 里是字符串数组 */
  messageId?: string[] | string | null
  inReplyTo?: string[] | string | null
  references?: string[] | string | null
  receivedAt?: string | null
  subject?: string | null
}

export interface ThreadNode {
  emailId: string
  /** 父邮件的 emailId；根节点为 null */
  parentId: string | null
  childIds: string[]
  /** 距离根的层数（根为 0） */
  depth: number
  receivedAt: string
}

export interface ThreadTree {
  threadId: string
  /** 全部邮件 id，按 receivedAt 升序（时间相同按 id 字典序，保证可重入） */
  emailIds: string[]
  nodes: Record<string, ThreadNode>
  /** 根节点 id（可能多于一棵子树：同线程被拆散时会有多个根） */
  roots: string[]
  /** 最新一封（展开显示的那封） */
  newestId: string
  /** 其余邮件（折叠部分），顺序保持升序 */
  collapsedIds: string[]
  collapsedCount: number
  /** 出现过的引用环，便于调试与自检；正常为空数组 */
  cycles: string[][]
  /** 找不到父引用而退化为根的邮件 */
  orphans: string[]
  /** 最新一封的时间戳（排序用；无法解析时为 0） */
  newestTime: number
}

/* -------------------------------- 小工具 -------------------------------- */

function toArray(v: string[] | string | null | undefined): string[] {
  if (!v) return []
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x.length > 0)
  return typeof v === 'string' && v ? [v] : []
}

/** 去掉 JMAP creation-ref 的 `#` 与尖括号/空白，便于比对 Message-ID */
function normalizeMessageId(v: string): string {
  return v.trim().replace(/^#/, '').replace(/^<|>$/g, '').toLowerCase()
}

function timeOf(e: ThreadEmailInput): number {
  const t = Date.parse(e.receivedAt ?? '')
  return Number.isNaN(t) ? 0 : t
}

/** receivedAt 升序，同时间按 id 稳定排序 */
function byReceivedThenId(a: ThreadEmailInput, b: ThreadEmailInput): number {
  const d = timeOf(a) - timeOf(b)
  if (d !== 0) return d
  return String(a.id).localeCompare(String(b.id))
}

/** 单个 emailId 归一化后的 Message-ID（取第一个，JMAP 一般只有一个） */
function primaryMessageId(e: ThreadEmailInput): string | null {
  const ids = toArray(e.messageId).map(normalizeMessageId).filter(Boolean)
  return ids[0] ?? null
}

/* ------------------------------ 线程分组 ------------------------------ */

/**
 * 线程分组：先按服务器给的 `threadId` 分桶，再**按引用把被拆散的一家人并回来**。
 *
 * 为什么第二步不可省：实测（正常模式 Stalwart 0.16.26）通过 JMAP 建出来的回复，
 * `inReplyTo`/`references` 都读得回来、也真的写进了导出的 MIME 头，**但 `threadId` 是各给各的**
 * （根在 Drafts/Inbox、回复隔 3 秒重读，都一样不成链；`Email/query` 的 `inThread:<根>` 也只命中根）。
 * 只按 threadId 分桶的话，列表里每封信自成一线程，回复永远挂不到父邮件下面。
 * 服务器哪天开始正确成链，这一步就是无害的幂等合并。
 *
 * 合并只认「引用指向的 Message-ID 属于本批邮件」，指向批外的父邮件不动（父不在这里，
 * 本来就无从合并），所以「引用不到父邮件 → 退化为根、不丢邮件」这条要求不受影响。
 */
export function groupByThread(emails: ThreadEmailInput[]): ThreadEmailInput[][] {
  const valid = emails.filter((e) => !!e && typeof e.id === 'string' && !!e.id)
  const bucketOf = new Map<string, string>()
  for (const e of valid) {
    bucketOf.set(e.id, e.threadId && e.threadId.length > 0 ? e.threadId : `single:${e.id}`)
  }

  // 并查集：键是桶名，父指针指向合并后的代表元
  const up = new Map<string, string>()
  const find = (k: string): string => {
    let cur = up.get(k) ?? k
    if (cur === k) return k
    const stack: string[] = []
    while (true) {
      stack.push(cur)
      const next = up.get(cur)
      if (!next || next === cur) break
      cur = next
    }
    for (const node of stack) up.set(node, cur)
    return cur
  }
  const union = (a: string, b: string): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) up.set(rb, ra)
  }

  const msgToEmail = new Map<string, string>()
  for (const e of valid) {
    const mid = primaryMessageId(e)
    if (mid) msgToEmail.set(mid, e.id)
  }
  for (const e of valid) {
    const refs = [...toArray(e.references), ...toArray(e.inReplyTo)].map(normalizeMessageId).filter(Boolean)
    for (const ref of refs) {
      const pid = msgToEmail.get(ref)
      if (pid && pid !== e.id) union(bucketOf.get(e.id)!, bucketOf.get(pid)!)
    }
  }

  const map = new Map<string, ThreadEmailInput[]>()
  for (const e of valid) {
    const key = find(bucketOf.get(e.id)!)
    const list = map.get(key)
    if (list) list.push(e)
    else map.set(key, [e])
  }
  for (const list of map.values()) list.sort(byReceivedThenId)
  return [...map.values()]
}

/* ------------------------------ 建树核心 ------------------------------ */

/**
 * 找 parent 的候选：
 * references 从后往前（越靠后越接近当前邮件的直接父级）；再退回 inReplyTo。
 * 只接受「本线程里存在的、且不是自己、且不会形成环」的候选。
 */
function resolveParent(
  self: ThreadEmailInput,
  msgIdToEmail: Map<string, string>,
  idSet: Set<string>,
  parentIdOf: Record<string, string | null>,
  timeById: Record<string, number>,
): { parentId: string | null; cycleWith: string | null } {
  const selfTime = timeById[self.id] ?? 0
  const candidates: string[] = []
  const refs = toArray(self.references).map(normalizeMessageId).reverse()
  for (const r of refs) {
    const hit = msgIdToEmail.get(r)
    if (hit) candidates.push(hit)
  }
  for (const r of toArray(self.inReplyTo).map(normalizeMessageId)) {
    const hit = msgIdToEmail.get(r)
    if (hit) candidates.push(hit)
  }
  for (const cand of candidates) {
    if (cand === self.id) continue
    if (!idSet.has(cand)) continue
    // 父邮件不能比当前邮件晚：时间乱序或人为构造的环都在这一步被挡住
    if ((timeById[cand] ?? 0) > selfTime) continue
    // 成环：不连边，退化为根（同时记录下来，自检用）
    if (wouldCycle(cand, self.id, parentIdOf)) return { parentId: null, cycleWith: cand }
    return { parentId: cand, cycleWith: null }
  }
  return { parentId: null, cycleWith: null }
}

/** candidate 是否已经是 self 的后代（是则连边会成环） */
function wouldCycle(candidateId: string, selfId: string, parentIdOf: Record<string, string | null>): boolean {
  const guard = new Set<string>()
  let cur: string | null = candidateId
  while (cur) {
    if (cur === selfId) return true
    if (guard.has(cur)) return true // 引用链本身已有环
    guard.add(cur)
    if (guard.size > 512) return true // 兜底：超深直接判环
    cur = parentIdOf[cur] ?? null
  }
  return false
}

function computeDepths(nodes: Record<string, ThreadNode>, roots: string[]): void {
  const stack: Array<{ id: string; depth: number }> = roots.map((id) => ({ id, depth: 0 }))
  const seen = new Set<string>()
  while (stack.length > 0) {
    const { id, depth } = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const node = nodes[id]
    if (!node) continue
    node.depth = depth
    for (const child of node.childIds) stack.push({ id: child, depth: depth + 1 })
  }
  // 环里剩下的节点（seen 没覆盖到）按升序挂到根，保证 depth 一定有值
  for (const id of Object.keys(nodes)) {
    if (!seen.has(id)) {
      nodes[id].depth = 0
      if (!roots.includes(id)) roots.push(id)
    }
  }
}

/** 一个线程：扁平邮件 → 线程树 */
export function buildThreadTree(emails: ThreadEmailInput[]): ThreadTree {
  const sorted = [...emails].sort(byReceivedThenId)
  const idSet = new Set(sorted.map((e) => e.id))
  const msgIdToEmail = new Map<string, string>()
  for (const e of sorted) {
    const mid = primaryMessageId(e)
    // 先出现的优先（同一 Message-ID 被重复投递时不覆盖）
    if (mid && !msgIdToEmail.has(mid)) msgIdToEmail.set(mid, e.id)
  }

  const parentIdOf: Record<string, string | null> = {}
  const timeById: Record<string, number> = {}
  for (const e of sorted) timeById[e.id] = timeOf(e)
  const cycles: string[][] = []
  for (const e of sorted) parentIdOf[e.id] = null

  // 两趟：第一趟父邮件通常已在集合里；第二趟补齐「父后到」的情况
  for (let pass = 0; pass < 2; pass += 1) {
    for (const e of sorted) {
      if (parentIdOf[e.id]) continue
      const { parentId, cycleWith } = resolveParent(e, msgIdToEmail, idSet, parentIdOf, timeById)
      if (cycleWith) cycles.push([e.id, cycleWith])
      if (parentId) parentIdOf[e.id] = parentId
    }
  }

  const nodes: Record<string, ThreadNode> = {}
  for (const e of sorted) {
    nodes[e.id] = { emailId: e.id, parentId: parentIdOf[e.id] ?? null, childIds: [], depth: 0, receivedAt: e.receivedAt ?? '' }
  }
  const roots: string[] = []
  for (const e of sorted) {
    const parent = parentIdOf[e.id]
    if (parent && nodes[parent]) nodes[parent].childIds.push(e.id)
    else roots.push(e.id)
  }
  for (const node of Object.values(nodes)) node.childIds.sort((a, b) => a.localeCompare(b))
  computeDepths(nodes, roots)

  const orphans = sorted.filter((e) => {
    const hasRef = toArray(e.references).length > 0 || toArray(e.inReplyTo).length > 0
    return hasRef && parentIdOf[e.id] === null
  }).map((e) => e.id)

  const emailIds = sorted.map((e) => e.id)
  // 展开的是时间最新的一封（不是树里最深的：乱序投递时最深的不一定最新）
  let newestId = ''
  let newestTime = -1
  for (const e of sorted) {
    const t = timeOf(e)
    if (t > newestTime) {
      newestTime = t
      newestId = e.id
    }
  }
  const collapsedIds = emailIds.filter((id) => id !== newestId)

  return {
    threadId: sorted[0]?.threadId || sorted[0]?.id || '',
    emailIds,
    nodes,
    roots,
    newestId,
    collapsedIds,
    collapsedCount: collapsedIds.length,
    cycles,
    orphans,
    newestTime: Math.max(newestTime, 0),
  }
}

/** 多线程：返回按「最新一封时间」倒序的线程列表（列表页直接 map 渲染） */
export function buildThreadTrees(emails: ThreadEmailInput[]): ThreadTree[] {
  return groupByThread(emails)
    .map(buildThreadTree)
    .sort((a, b) => {
      if (b.newestTime !== a.newestTime) return b.newestTime - a.newestTime
      return b.threadId.localeCompare(a.threadId)
    })
}

/**
 * 列表页一行的摘要：发件人显示名、主题、时间、折叠数量。
 * 传 emails（带 subject/receivedAt）才能算准，故单独暴露给页面调用。
 */
export interface ThreadRow {
  threadId: string
  tree: ThreadTree
  /** 展开显示的那封（最新） */
  primaryEmailId: string
  collapsedEmailIds: string[]
  /** 线程内全部邮件 id，按时间升序 */
  allEmailIds: string[]
  /** 是否有超过一封（决定是否显示「N 封」计数） */
  hasChildren: boolean
  /** 折叠起来的封数（列表页显示 +1 用） */
  collapsedCount: number
}

export function threadRows(trees: ThreadTree[]): ThreadRow[] {
  return trees.map((tree) => ({
    threadId: tree.threadId,
    tree,
    primaryEmailId: tree.newestId,
    collapsedEmailIds: tree.collapsedIds,
    allEmailIds: tree.emailIds,
    hasChildren: tree.collapsedCount > 0,
    collapsedCount: tree.collapsedCount,
  }))
}

/** 展开线程里的全部邮件（单层折叠语义：折叠部分按时间升序补在展开那封之前） */
export function flattenForReading(row: ThreadRow): string[] {
  const primary = row.primaryEmailId
  const rest = row.collapsedEmailIds.filter((id) => id !== primary)
  return [...rest, primary]
}
