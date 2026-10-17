import { useQuery } from '@tanstack/react-query'
import { api } from '@/framework/request/http'

export interface StatValue {
  value: number
  delta?: number
}

export interface DashboardStats {
  users: StatValue
  todayLogin: StatValue
  unreadMessages: StatValue
  storage: { usedGb: number; totalGb: number; percent: number; delta?: number }
  loginTrend: Array<{ date: string; logins: number; failures: number }>
  requestTrend: Array<{ date: string; requests: number; errors: number }>
  operTypes: Array<{ type: string; value: number }>
  todos: Array<{ id: string; kind: 'message' | 'notice'; title: string; time: string }>
  recentNotices: Array<{ id: string; title: string; type: string; level: string; publishAt: string }>
}

export function useDashboardStats() {
  return useQuery({ queryKey: ['dashboard', 'stats'], queryFn: () => api.get<DashboardStats>('/dashboard/stats') })
}
