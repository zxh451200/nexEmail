import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, api } from '@/framework/request/http'
import type { AxiosRequestConfig } from 'axios'
import type { Page, PageQuery } from '@/framework/request/types'

export interface Maildomain {
  id: string
  domain: string
  dkimSelector: string
  checkedAt: string | null
  checkResult: string
  remark: string
  createdAt: string
  updatedAt: string
}

export interface MaildomainForm {
  domain: string
  dkimSelector: string
  checkedAt: string | null
  checkResult: string
  remark: string
}

/** 列表查询：keyword 与各筛选项（字典 / 引用字段的值）。 */
export type MaildomainQuery = PageQuery

/**
 * POST /maildomains/:id/check 的响应体：`{data:{items:[…]}}`
 * （见 internal/modules/maildomain/handler.go 的 response.OK(c, gin.H{"items": items})）。
 * 单项形状唯一权威：internal/mail/dnscheck.Item 的 {kind, host, expect, found(bool), records[], hint}。
 * 后端没有 pass 字段；mock 已对齐同一形状，所以这里不再兼容第二套字段。
 */
export interface MaildomainCheckItem {
  kind: string
  host: string
  expect: string
  found: boolean
  records: string[]
  hint: string
}

/** 后端只回 {items}（见 internal/modules/maildomain/handler.go 的 Check）；体检时间落在域名行上。 */
export interface MaildomainCheckResponse {
  items: MaildomainCheckItem[]
}

/** 体检项是否通过：只看后端的 found。 */
export function checkItemPassed(item: MaildomainCheckItem): boolean {
  return item.found === true
}

/** 体检结果的记录行。 */
export function checkItemRecords(item: MaildomainCheckItem): string[] {
  return (item.records ?? []).filter((x) => x.trim() !== '')
}

const KEY = ['maildomain'] as const

export function useMaildomainList(query: MaildomainQuery) {
  return useQuery({
    queryKey: [...KEY, 'list', query],
    queryFn: () => api.get<Page<Maildomain>>('/maildomains', query),
    placeholderData: keepPreviousData,
  })
}

export function useSaveMaildomain() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id?: string; data: MaildomainForm }) =>
      id ? api.put<Maildomain>(`/maildomains/${id}`, data) : api.post<Maildomain>('/maildomains', data),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

export function useDeleteMaildomains() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) =>
      ids.length === 1 ? api.del(`/maildomains/${ids[0]}`) : api.del('/maildomains', { ids: ids.join(',') }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

/** 体检静默进行：DNS 不合格的 4xx / 上游错误文案由弹窗就地显示。 */
const silent: AxiosRequestConfig = { silent: true }

/**
 * 域名体检：POST /maildomains/:id/check。
 * 后端已把结果写进 check_result / checked_at，所以成功后顺带失效列表查询。
 */
export function useCheckMaildomain() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.post<MaildomainCheckResponse>(`/maildomains/${id}/check`, {}, silent),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

/** 后端 message 优先（域名无效、DNS 查询失败等原因只有后端知道）。 */
export function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback
  if (e instanceof Error) return e.message || fallback
  return fallback
}
