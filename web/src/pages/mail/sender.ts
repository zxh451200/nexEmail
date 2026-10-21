/**
 * 外部发件人判定（纯函数）。
 *
 * 只回答“这封信是不是从本账号之外的域发来的”，不做信誉判断。
 * 显示名里写成自己的域、实际地址却在别的域时单独标 spoof——这是最常见的冒充形状，
 * 但界面上措辞只说“显示名与实际域名不一致”，不替用户下诈骗结论。
 */
import type { EmailAddress } from './api.ts'

export type SenderKind = 'internal' | 'external' | 'spoof' | 'unknown'

export interface SenderRelation {
  kind: SenderKind
  domain: string | null
}

function domainOf(email: string | null | undefined): string | null {
  const cleaned = (email ?? '').trim().replace(/^<|>$/g, '')
  const at = cleaned.lastIndexOf('@')
  if (at < 0) return null
  const domain = cleaned
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/[)>.,;]+$/, '')
  return domain && !/\s/.test(domain) ? domain : null
}

export function senderRelation(
  from: EmailAddress | null | undefined,
  ownAddresses: Array<string | null | undefined>,
): SenderRelation {
  const domain = domainOf(from?.email)
  if (!domain) return { kind: 'unknown', domain: null }
  const own = new Set(
    ownAddresses
      .map((address) => domainOf(address))
      .filter((d): d is string => !!d),
  )
  if (own.has(domain)) return { kind: 'internal', domain }
  const name = (from?.name ?? '').toLowerCase()
  for (const d of own) {
    if (name.includes(`@${d}`) || name.includes(d)) return { kind: 'spoof', domain }
  }
  return { kind: 'external', domain }
}
