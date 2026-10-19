/**
 * 文件夹管理的纯逻辑（2026-10-19 实测形状决定这里的形状）。
 *
 * 上游三条事实：
 * · `Mailbox/set.create` 的 `parentId` 认（`#别名` 与真邮箱 id 都行），`Mailbox/get` 原样读回 —— 子文件夹做得了。
 * · 删除有子级的邮箱回 `notDestroyed:{id:{type:"mailboxHasChild"}}`，**同一批里先删子也救不了父**
 *   （实测同一批：子级 destroyed、父级仍拒）。所以删除必须按「一轮一层」发多次。
 * · `Email/query.filter.inMailbox` **不递归**（信在子级、查父级回空 ids），
 *   而且**只接受单个 id**：给它数组（哪怕只有一个元素）是整批 HTTP 400 `notRequest`，
 *   连方法级错误都不是（2026-10-19 实测）。所以「连同子文件夹一起看」只能一个邮箱一条查询，
 *   上游不会替你把子树并起来。
 * · 删除**非空**邮箱会被拒：`notDestroyed:{id:{type:"mailboxHasEmail",description:"Mailbox is not empty."}}`，
 *   所以删文件夹要先清邮件、再一轮一层删邮箱（`destroyRounds` + `doomedMailboxIds`）。
 */

export interface FolderNode {
  id: string
  parentId?: string | null
}

/** 直接子级（不含自己）。parentId 为空/为自己不参与，脏数据下也不会自引用成环。 */
export function childrenOf<T extends FolderNode>(all: T[], id: string): T[] {
  return all.filter((x) => x.id !== id && x.parentId != null && x.parentId === id)
}

/**
 * 后代（不含自己），**深度优先、后序**：最里的先出现。
 *  visited 集合保证脏数据（ parentId 指回祖先）不会无限递归。
 */
export function descendantsOf<T extends FolderNode>(all: T[], id: string): T[] {
  const out: T[] = []
  const seen = new Set<string>([id])
  const walk = (parent: string) => {
    for (const c of childrenOf(all, parent)) {
      if (seen.has(c.id)) continue
      seen.add(c.id)
      walk(c.id)
      out.push(c)
    }
  }
  walk(id)
  return out
}

/**
 * 删除要分几轮、每轮删哪些：每一轮都是「当前所有没有子级的叶子」，从最里层剥到目标自己。
 * 返回的每个数组就是一次 `Mailbox/set.destroy`。
 */
export function destroyRounds<T extends FolderNode>(all: T[], id: string): string[][] {
  const target = all.find((x) => x.id === id)
  if (!target) return []
  const doomed = new Set<string>([id, ...descendantsOf(all, id).map((x) => x.id)])
  const remaining = new Set(doomed)
  const rounds: string[][] = []
  // 每轮摘掉「子级已不在 remaining 里」的那些；剩下的一定是还有子级要删的，会被上游判 mailboxHasChild
  while (remaining.size > 0) {
    const leaf = [...remaining].filter((x) => !all.some((mb) => mb.parentId === x && remaining.has(mb.id)))
    if (leaf.length === 0) {
      // 只有脏数据（环）才会走到这里，别死循环
      rounds.push([...remaining])
      break
    }
    rounds.push(leaf)
    for (const x of leaf) remaining.delete(x)
  }
  return rounds
}

/**
 * 「连同子文件夹一起看」的作用范围：自己 + 后代。
 *
 * `inMailbox` 只认单值，所以这个视图只能一个邮箱发一条查询再在客户端合并——
 * 因此范围必须有上限：超过 cap 个邮箱时**不给这个视图**（返回 capped），
 * 而不是悄悄只合并前 N 个、让用户以为看全了。
 */
export function subtreeScopeIds<T extends FolderNode>(
  all: T[],
  id: string,
  cap = 20,
): { ids: string[]; capped: boolean } {
  const kids = descendantsOf(all, id).map((x) => x.id)
  const allIds = [id, ...kids]
  if (allIds.length > cap) return { ids: allIds.slice(0, cap), capped: true }
  return { ids: allIds, capped: false }
}

/**
 * 删一个文件夹时，会被牵连的全部邮箱 id（自己 + 后代，**后序**：最里的在前）。
 * 用来先把里面的邮件清掉——实测上游不允许删非空邮箱（`mailboxHasEmail`）。
 */
export function doomedMailboxIds<T extends FolderNode>(all: T[], id: string): string[] {
  const self = all.find((x) => x.id === id)
  return self ? [...descendantsOf(all, id).map((x) => x.id), self.id] : []
}

/** 面包屑标签：`父 / 子`；根就是自己的名字。只做展示，不参与任何请求。 */
export function folderLabel<T extends FolderNode>(all: T[], id: string, nameOf: (node: T) => string): string {
  const byId = new Map(all.map((x) => [x.id, x]))
  const parts: string[] = []
  const seen = new Set<string>()
  let cur = byId.get(id)
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    parts.unshift(nameOf(cur))
    cur = cur.parentId != null ? byId.get(cur.parentId) : undefined
  }
  return parts.join(' / ')
}

/**
 * 新建/改名前唯一能确定地说「上游不会因为名字而拒」的检查就是非空。
 * 实测没有对名称长度、斜杠、重名做过任何承诺，所以这里**不加**没测过的规则，
 * 只把纯空白挡掉（那是客户端自己就该挡的）。
 */
export function normalizeMailboxName(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, ' ')
  return trimmed.length > 0 ? trimmed : null
}
