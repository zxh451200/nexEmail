/**
 * 列表区间选择（Shift 连选）的纯函数。
 * 以当前可见行顺序为准：锚点和目标都在列表里才取闭区间；任一落空只选目标，
 * 不拿别页/别的筛选结果去拼一段用户没看见的范围。
 */
/** 拖拽移动的目标集合：拖的是已选中的一封，就带上整批已选；否则只拖这一封 */
export function draggedSelection(selected: string[], id: string): string[] {
  return selected.includes(id) ? selected : [id]
}

export function rangeSelection(visibleIds: string[], anchor: string | null, target: string): string[] {
  const targetIndex = visibleIds.indexOf(target)
  if (targetIndex < 0) return [target]
  const anchorIndex = anchor ? visibleIds.indexOf(anchor) : -1
  if (anchorIndex < 0) return [target]
  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)
  return visibleIds.slice(start, end + 1)
}
