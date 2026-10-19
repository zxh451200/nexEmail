/**
 * 轮询增量（`Email/changes` / `Mailbox/changes`）里两条**实测**出来的纯规则。
 * 单独成文件只为了让它能在 node 里被直接测到——放在 jmap.ts 里就得拖着 axios 才能跑。
 *
 * 实测环境：Stalwart 0.16.26，2026-10-19，recovery 实例上由 recovery 管理员代跑普通账号。
 */

/**
 * 第一帧（还不知道 state）该发什么。
 *
 * 真机对 `sinceState` 的三种回答：
 * · `{"sinceState":null}` → 方法层 `invalidArguments`，`invalid type: null, expected a borrowed string`
 * · `"init"` / `""` / 没发过的 token → 方法层 `invalidArguments`，`invalid JMAP State`
 * · **整个键省略** → 正常返回，并把已有 id 全列进 `created`
 *
 * 也就是说 RFC 里的"从头开始"在这台服务器上不是靠某个魔法字符串表达的，而是靠**不传**。
 * 客户端早期写法是 `{ sinceState }`（null 直接进 JSON），于是每次首帧/每次出错后的
 * 重试都必定抛错——界面表现为"永远不自动刷新"，而所有基于 mock 的测试当时都是绿的。
 */
export function changesArgs(sinceState: string | null): Record<string, unknown> {
  return sinceState === null ? {} : { sinceState }
}

export interface ChangesShape {
  created?: string[] | null
  updated?: string[] | null
  destroyed?: string[] | null
  newState?: string
}

/**
 * 这一帧要不要重新拉数据。
 *
 * 键名必须是 `created`：`new` 这个字段在 JMAP 里根本不存在，读它恒得 undefined，
 * 于是**新邮件到达永远不会被判定成 changed**（只有已读/删除走的 `updated` 才碰得到）。
 */
export function changesFound(r: ChangesShape | null | undefined): boolean {
  if (!r) return false
  const created = r.created ?? []
  const updated = r.updated ?? []
  const destroyed = r.destroyed ?? []
  return created.length + updated.length > 0 || destroyed.length > 0
}
