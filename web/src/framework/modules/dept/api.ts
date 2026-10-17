import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/framework/request/http'

export interface SysDept {
  id: string
  name: string
  parentId: string | null
  sort: number
  leaderId?: string
  leaderName?: string
  phone?: string
  email?: string
  status: '1' | '0'
  createdAt?: string
  updatedAt?: string
  children?: SysDept[]
}

export type SysDeptInput = Omit<SysDept, 'id' | 'children' | 'createdAt' | 'updatedAt' | 'leaderName'>

export function useDeptTree() {
  return useQuery({ queryKey: ['dept', 'tree'], queryFn: () => api.get<SysDept[]>('/depts/tree') })
}

export function useCreateDept() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: SysDeptInput) => api.post<SysDept>('/depts', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['dept'] }),
  })
}

export function useUpdateDept() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...body }: SysDeptInput & { id: string }) => api.put<SysDept>(`/depts/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['dept'] }),
  })
}

export function useDeleteDept() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.del<null>(`/depts/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['dept'] }),
  })
}

export function useSortDepts() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (v: { parentId: string | null; ids: string[] }) => api.put<null>('/depts/sort', v),
    onSettled: () => qc.invalidateQueries({ queryKey: ['dept'] }),
  })
}

export function countDescendants(node: SysDept): number {
  return (node.children ?? []).reduce((n, c) => n + 1 + countDescendants(c), 0)
}
