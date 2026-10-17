import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/framework/request/http'
import type { Page } from '@/framework/request/types'

export interface OperLog {
  id: string
  module: string
  type: string
  operator: string
  ip: string
  location?: string
  status: 'success' | 'failed'
  costMs: number
  method: string
  url: string
  params?: unknown
  response?: unknown
  errorStack?: string
  createdAt: string
}

export interface OperLogQuery {
  page: number
  pageSize: number
  keyword?: string
  status?: string
  type?: string
  startDate?: string
  endDate?: string
}

export function useOperLogList(query: OperLogQuery) {
  return useQuery({
    queryKey: ['operLog', 'list', query],
    queryFn: () => api.get<Page<OperLog>>('/oper-logs', { ...query }),
    placeholderData: keepPreviousData,
  })
}

/** 导出：按当前筛选条件取回全部（上限 5000 条） */
export function fetchAllOperLogs(query: Omit<OperLogQuery, 'page' | 'pageSize'>) {
  return api.get<Page<OperLog>>('/oper-logs', { ...query, page: 1, pageSize: 5000 })
}

export function useDeleteOperLogs() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) => api.del<null>('/oper-logs', { ids: ids.join(',') }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['operLog'] }),
  })
}

/** 清理 N 天前的日志；days=0 表示全部清空 */
export function useCleanOperLogs() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (days: number) => api.post<{ removed: number }>('/oper-logs/clean', { days }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['operLog'] }),
  })
}
