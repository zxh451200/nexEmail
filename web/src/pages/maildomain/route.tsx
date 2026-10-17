import { lazy } from 'react'
import type { ModuleRoute } from '@/framework/router/types'

export const routes: ModuleRoute[] = [
  {
    path: 'maildomain',
    component: lazy(() => import('./MaildomainPage')),
    perm: 'maildomain:list',
    menu: { title: 'maildomain.menu', icon: 'FileText', order: 100, group: 'content' },
  },
]
