/**
 * 路径归一化：session 里自报的端点（`/api/v1/mail/jmap` 之类）要交给**带 baseURL 的 axios**，
 * 而 baseURL 可能是相对路径（`/api/v1`），也可能是绝对地址（跨域部署时写的 `https://api.example/api/v1`）。
 *
 * 这里踩过一次真坑：旧实现拿**原始字符串**去 `startsWith(API_BASE)`，
 * 于是 baseURL 是绝对地址时永远匹配不上，路径原样带着 `/api/v1` 前缀交给 axios，
 * 拼出来就是 `/api/v1/api/v1/mail/jmap` → 404「资源不存在」，而页面只显示成"读不到邮箱"。
 * 所以判据必须是 **baseURL 的 pathname**，不是它的原始写法。
 */

/** 取 base 的路径部分（去掉结尾斜杠）；非法输入退回 `/api/v1`。 */
export function apiBasePath(base: string | undefined): string {
  const raw = (base ?? '').trim() || '/api/v1'
  try {
    const p = new URL(raw, 'http://local.invalid').pathname
    const trimmed = p.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  } catch {
    return '/api/v1'
  }
}

/**
 * 把 session 自报的路径换算成"相对 baseURL"的路径。
 * - 带 origin 的绝对地址只取 pathname+search；
 * - 命中 base 路径前缀就剥掉（避免 `/api/v1/api/v1/...`）；
 * - 剥完为空就退回 `/`。
 */
export function stripApiBase(pathOrUrl: string, base: string | undefined): string {
  let pathWithSearch = pathOrUrl
  try {
    const abs = new URL(pathOrUrl, 'http://local.invalid')
    pathWithSearch = abs.pathname + abs.search
  } catch {
    // 不是合法 URL 就按路径处理
  }
  const root = apiBasePath(base)
  // 必须按**路径段**匹配：`/api/v10/...` 不能被 `/api/v1` 当成自己的前缀吃掉
  if (root !== '/' && (pathWithSearch === root || pathWithSearch.startsWith(root + '/'))) {
    const rest = pathWithSearch.slice(root.length)
    return rest === '' ? '/' : rest
  }
  return pathWithSearch
}