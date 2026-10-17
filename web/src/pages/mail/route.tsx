import { lazy } from 'react'
import type { ModuleRoute } from '@/framework/router/types'

/**
 * 邮箱 webmail 路由（自动发现，不用改路由壳）。
 * perm 统一 mail:view；写操作按钮用 mail:use（Can 包裹）。
 * group 用框架已有的 'content'，order 排在 maildomain/mailaccount（100）之后。
 */
export const routes: ModuleRoute[] = [
  {
    path: 'mail',
    component: lazy(() => import('./MailPage')),
    perm: 'mail:view',
    menu: { title: 'mail.menu', icon: 'Mail', order: 110, group: 'content' },
  },
  {
    path: 'mail/setup',
    component: lazy(() => import('./ClientSetupPage')),
    perm: 'mail:view',
    menu: { title: 'mail.setup.menu', icon: 'Cable', order: 112, group: 'content' },
  },
  {
    path: 'mail/check',
    component: lazy(() => import('./DomainCheckPage')),
    perm: 'mail:view',
    menu: { title: 'mail.check.menu', icon: 'ShieldCheck', order: 113, group: 'content' },
  },
  {
    // 安全清洗自检页：开发期用，不进菜单
    path: 'mail/selfcheck',
    component: lazy(() => import('./MailSelfCheck')),
    perm: 'mail:view',
    hidden: true,
  },
]
