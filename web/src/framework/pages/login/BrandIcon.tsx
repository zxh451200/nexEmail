import type { IconDefinition } from '@ant-design/icons-svg/lib/types'
import DingtalkOutlined from '@ant-design/icons-svg/es/asn/DingtalkOutlined'
import GithubOutlined from '@ant-design/icons-svg/es/asn/GithubOutlined'
import GoogleOutlined from '@ant-design/icons-svg/es/asn/GoogleOutlined'
import WechatWorkOutlined from '@ant-design/icons-svg/es/asn/WechatWorkOutlined'

interface SvgNode {
  tag: string
  attrs: Record<string, string>
  children?: SvgNode[]
}

/** 把 Ant Design 图标数据（MIT）渲染成跟随文字颜色的内联 SVG */
function makeIcon(def: IconDefinition) {
  const root = def.icon as SvgNode // 这几个都是单色图标，icon 是对象而不是函数
  return function BrandIcon({ className }: { className?: string }) {
    return (
      <svg viewBox={root.attrs.viewBox} className={className} fill="currentColor" aria-hidden="true" focusable="false">
        {(root.children ?? []).map((c, i) => (
          <path key={i} d={c.attrs.d} />
        ))}
      </svg>
    )
  }
}

export const WecomIcon = makeIcon(WechatWorkOutlined)
export const DingtalkIcon = makeIcon(DingtalkOutlined)
export const GoogleIcon = makeIcon(GoogleOutlined)
export const GithubIcon = makeIcon(GithubOutlined)

/** 飞书：主流图标库都没收录，这是自绘的简化燕尾标记（非官方标志），拿到官方 SVG 后替换这里即可 */
export function FeishuIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M3 6.5c3.7.1 7 1.8 9.2 4.5 1.3-2.8 3.8-4.6 7.3-5-1 3.8-3.3 6.4-6.6 7.5-3.2 1.1-6.6.2-9.9-2.8V6.5z" />
      <path d="M12.2 13.2c2.4 1.5 5.2 1.8 8.3.6-1 3.5-3.9 5.9-8 6.1-3.1.1-5.8-.9-7.8-3 3.4.5 6.2-.6 7.5-3.7z" opacity="0.65" />
    </svg>
  )
}

/** OpenID 官方标志（Simple Icons，CC0） */
export function OidcIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M14.54.889l-3.63 1.773v18.17c-4.15-.52-7.27-2.78-7.27-5.5 0-2.58 2.8-4.75 6.63-5.41v-2.31C4.42 8.322 0 11.502 0 15.332c0 3.96 4.74 7.24 10.91 7.78l3.63-1.71V.888m.64 6.724v2.31c1.43.25 2.71.7 3.76 1.31l-1.97 1.11 7.03 1.53-.5-5.21-1.87 1.06c-1.74-1.06-3.96-1.81-6.45-2.11z" />
    </svg>
  )
}
