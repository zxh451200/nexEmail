/**
 * 搜索命中词的高亮（纯逻辑）。
 *
 * JMAP 不告诉客户端"命中在哪个位置"，连 `preview` 都只是正文前缀，
 * 所以这里只做一件克制的事：在**已经拿到的文本**里按字面找关键词并切段，
 * 找不到就原样返回——绝不猜测、绝不因为"搜索有结果"就把整行都标成命中。
 */
export interface HighlightPart {
  text: string
  /** true = 这是被关键词命中的那一段 */
  hit: boolean
}

/**
 * 把 text 按 term 的字面出现切成交替片段（大小写不敏感）。
 * term 为空/纯空白、或没有出现时，返回单个未命中片段（调用方可以据此跳过 <mark>）。
 * term 按**字面**处理：`a.b` 不会把 `axb` 当成命中。
 */
export function splitHighlight(text: string, term: string): HighlightPart[] {
  const src = String(text ?? '')
  const needle = String(term ?? '').trim()
  if (!src) return []
  if (!needle) return [{ text: src, hit: false }]
  const lowerSrc = src.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: HighlightPart[] = []
  let from = 0
  for (;;) {
    const at = lowerSrc.indexOf(lowerNeedle, from)
    if (at < 0) break
    if (at > from) parts.push({ text: src.slice(from, at), hit: false })
    parts.push({ text: src.slice(at, at + needle.length), hit: true })
    from = at + needle.length
  }
  if (parts.length === 0) return [{ text: src, hit: false }]
  if (from < src.length) parts.push({ text: src.slice(from), hit: false })
  return parts
}

export function hasHit(parts: HighlightPart[]): boolean {
  return parts.some((p) => p.hit)
}