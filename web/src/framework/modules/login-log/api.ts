import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/framework/request/http'
import type { Page } from '@/framework/request/types'

export const LOGIN_TYPES = ['password', 'phone', 'wecom', 'dingtalk', 'feishu', 'google', 'github', 'oidc'] as const
export type LoginType = (typeof LOGIN_TYPES)[number]

/** 失败原因只给分类，不暴露细节（防账号枚举） */
export type FailReason = 'credentials' | 'captcha' | 'locked' | 'disabled' | 'blocked' | 'other'

export interface LoginLog {
  id: string
  username: string
  loginType: LoginType
  ip: string
  location?: string
  browser?: string
  os?: string
  status: 'success' | 'failed'
  failReason?: FailReason
  createdAt: string
}

export interface LoginLogQuery {
  page: number
  pageSize: number
  keyword?: string
  status?: string
  loginType?: string
  startDate?: string
  endDate?: string
}

export function useLoginLogList(query: LoginLogQuery) {
  return useQuery({
    queryKey: ['loginLog', 'list', query],
    queryFn: () => api.get<Page<LoginLog>>('/login-logs', { ...query }),
    placeholderData: keepPreviousData,
  })
}

export function fetchAllLoginLogs(query: Omit<LoginLogQuery, 'page' | 'pageSize'>) {
  return api.get<Page<LoginLog>>('/login-logs', { ...query, page: 1, pageSize: 5000 })
}

export function useDeleteLoginLogs() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) => api.del<null>('/login-logs', { ids: ids.join(',') }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['loginLog'] }),
  })
}
