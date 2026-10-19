/**
 * 分页收集 id 的纯逻辑。
 *
 * 为什么要单独一个文件：删文件夹前要「把这个邮箱里的信全扫出来再删」，
 * 这是本项目唯一一条**会批量销毁数据**的路径。它的分页边界（正好一整页、
 * 最后一页不满、触到上限、上游重复回同一条 id）用真机很难穷举，
 * 但用假的分页函数可以在 node 里一秒跑完——所以把循环抠出来，别留在 I/O 里。
 */

export interface CollectResult {
  ids: string[]
  /** 扫到 maxPages 还没扫完：调用方必须把这个当成"没扫全"，不许假装删干净了 */
  truncated: boolean
}

/**
 * 反复调用 `fetchPage(position, limit)`，直到某页不满一页为止。
 * - 去重：同一 id 只保留第一次出现（上游不该重复，但重复会导致同一封信被删两次，
 *   第二次进 notDestroyed，把一次成功清空读成失败）。
 * - 任何一页抛错都向上抛：**不要**把已收集的部分当成结果返回，
 *   那会让调用方在"只看到一半"的情况下继续删。
 */
export async function collectPagedIds(
  fetchPage: (position: number, limit: number) => Promise<string[]>,
  pageSize: number,
  maxPages: number,
): Promise<CollectResult> {
  if (pageSize <= 0 || maxPages <= 0) return { ids: [], truncated: false }
  const seen = new Set<string>()
  const ids: string[] = []
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await fetchPage(page * pageSize, pageSize)
    for (const id of batch) {
      if (seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    if (batch.length < pageSize) return { ids, truncated: false }
  }
  return { ids, truncated: true }
}
