import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/framework/request/http'
import type { Page, PageQuery } from '@/framework/request/types'

export type TenantStatus = 'active' | 'suspended' | 'expired'

export interface TenantRow {
  id: string
  name: string
  domain: string
  packageId: string
  /** ISO 时间 */
  expireAt: string
  status: TenantStatus
  adminUsername: string
  createdAt: string
}

export interface TenantInput {
  name: string
  domain: string
  packageId: string
  expireAt: string
  status: string
  adminUsername: string
  /** 仅新建时提交 */
  adminPassword?: string
}

const KEY = ['tenant'] as const

export function useTenants(query: PageQuery) {
  return useQuery({
    queryKey: [...KEY, 'list', query],
    queryFn: () => api.get<Page<TenantRow>>('/tenants', query),
    placeholderData: keepPreviousData,
  })
}

function useInvalidate() {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ queryKey: KEY })
}

export function useSaveTenant() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, body }: { id?: string; body: TenantInput }) =>
      id ? api.put<TenantRow>(`/tenants/${id}`, body) : api.post<TenantRow>('/tenants', body),
    onSuccess: invalidate,
  })
}

export function useRenewTenant() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, expireAt }: { id: string; expireAt: string }) =>
      api.put<TenantRow>(`/tenants/${id}/renew`, { expireAt }),
    onSuccess: invalidate,
  })
}

export function useSetTenantStatus() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: TenantStatus }) =>
      api.put<TenantRow>(`/tenants/${id}/status`, { status }),
    onSuccess: invalidate,
  })
}

export function useDeleteTenants() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (ids: string[]) => api.del<null>('/tenants', { ids: ids.join(',') }),
    onSuccess: invalidate,
  })
}
