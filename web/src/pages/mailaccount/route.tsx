import { lazy } from 'react'
import type { ModuleRoute } from '@/framework/router/types'

export const routes: ModuleRoute[] = [
  {
    path: 'mailaccount',
    component: lazy(() => import('./MailaccountPage')),
    perm: 'mailaccount:list',
    menu: { title: 'mailaccount.menu', icon: 'FileText', order: 100, group: 'content' },
  },
]
