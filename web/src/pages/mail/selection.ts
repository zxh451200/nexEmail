/**
 * 列表区间选择（Shift 连选）的纯函数。
 * 以当前可见行顺序为准：锚点和目标都在列表里才取闭区间；任一落空只选目标，
 * 不拿别页/别的筛选结果去拼一段用户没看见的范围。
 */
export function rangeSelection(visibleIds: string[], anchor: string | null, target: string): string[] {
  const targetIndex = visibleIds.indexOf(target)
  if (targetIndex < 0) return [target]
  const anchorIndex = anchor ? visibleIds.indexOf(anchor) : -1
  if (anchorIndex < 0) return [target]
  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)
  return visibleIds.slice(start, end + 1)
}
