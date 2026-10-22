import { lazy } from 'react'
import type { ModuleRoute } from '@/framework/router/types'

/**
 * 邮箱 webmail 路由（自动发现，不用改路由壳）。
 * perm 按「这个页面实际会打哪条路由」定，不是按「看起来属于邮箱」定：
 *  - /mail 每次刷新都要 POST /mail/jmap（要 mail:use），只给 mail:view 的角色进来是一片空白，
 *    所以它要 mail:use；
 *  - /mail/setup 只读 GET /mail/session（mail:view）；
 *  - /mail/check 打的是 /maildomains 与 /maildomains/:id/check，要 maildomain:list，
 *    「体检」按钮另用 maildomain:edit 包裹。
 * group 用框架已有的 'content'，order 排在 maildomain/mailaccount（100）之后。
 */
export const routes: ModuleRoute[] = [
  {
    path: 'mail',
    component: lazy(() => import('./MailPage')),
    perm: 'mail:use',
    menu: { title: 'mail.menu', icon: 'Mail', order: 110, group: 'content' },
  },
  {
    // 日历：只打 /mail/jmap（Calendar* 方法），所以与 /mail 同权限
    path: 'mail/calendar',
    component: lazy(() => import('./CalendarPage')),
    perm: 'mail:use',
    menu: { title: 'mail.calendar.menu', icon: 'CalendarDays', order: 111, group: 'content' },
  },
  {
    // 企业通讯录：本地台账，不复用 Stalwart ContactCard
    path: 'mail/contacts',
    component: lazy(() => import('./ContactsPage')),
    perm: 'mail:use',
    menu: { title: 'mail.contacts.menu', icon: 'Users', order: 114, group: 'content' },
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
    perm: 'maildomain:list',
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
