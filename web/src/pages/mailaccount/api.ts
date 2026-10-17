import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, api } from '@/framework/request/http'
import type { AxiosRequestConfig } from 'axios'
import type { Page, PageQuery } from '@/framework/request/types'

export interface Mailaccount {
  id: string
  email: string
  userId: string
  displayName: string
  quotaMb: number
  status: string
  lastSyncAt: string | null
  /** Stalwart 侧对象 id：只在开通后才有值 */
  stalwartAccountId: string
  stalwartDomainId: string
  /** 是否已在邮件服务上开通（后端 View.provisioned） */
  provisioned: boolean
  createdAt: string
  updatedAt: string
}

export interface MailaccountForm {
  email: string
  userId: string
  displayName: string
  quotaMb: number
  status: string
  lastSyncAt: string | null
}

/** POST /mailaccounts/:id/provision 的响应：只有账号 id 与状态，绝不含明文口令。 */
export interface ProvisionResult {
  accountId: string
  provisioned: boolean
}

/** 口令台账行（GET /mailaccounts/:id/passwords，数组不分页；不含明文也不含密文）。 */
export interface MailaccountPassword {
  id: string
  accountId: string
  label: string
  /** Stalwart 侧对象 id，不是凭据 */
  appPasswordId: string
  revoked: boolean
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
}

/** 签发响应：台账字段 + 只出现一次的明文。 */
export interface IssuedPassword extends MailaccountPassword {
  password: string
}

export interface MailaccountPasswordForm {
  label: string
  /** 0 或缺省表示不过期（后端 bounds：min=0,max=3650） */
  expireDays?: number
}

/** 列表查询：keyword 与各筛选项（字典 / 引用字段的值）。 */
export type MailaccountQuery = PageQuery

const KEY = ['mailaccount'] as const

/**
 * 开通、口令与别名一律静默：失败文案由调用方就地显示（未配置邮件服务时后端是 503，
 * 框架拦截器对 503 本来就不弹 toast，见 framework/request/http.ts）。
 */
const silent: AxiosRequestConfig = { silent: true }

export function useMailaccountList(query: MailaccountQuery) {
  return useQuery({
    queryKey: [...KEY, 'list', query],
    queryFn: () => api.get<Page<Mailaccount>>('/mailaccounts', query),
    placeholderData: keepPreviousData,
  })
}

export function useSaveMailaccount() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id?: string; data: MailaccountForm }) =>
      id ? api.put<Mailaccount>(`/mailaccounts/${id}`, data) : api.post<Mailaccount>('/mailaccounts', data),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

export function useDeleteMailaccounts() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) =>
      ids.length === 1 ? api.del(`/mailaccounts/${ids[0]}`) : api.del('/mailaccounts', { ids: ids.join(',') }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

/** 在邮件服务上开通这个邮箱（建域/账号 + 签第一把口令，明文不回传）。 */
export function useProvisionMailaccount() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.post<ProvisionResult>(`/mailaccounts/${id}/provision`, undefined, silent),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

export function useMailaccountPasswords(accountId?: string) {
  return useQuery({
    queryKey: [...KEY, 'passwords', accountId ?? ''],
    queryFn: () => api.get<MailaccountPassword[]>(`/mailaccounts/${accountId}/passwords`, undefined, silent),
    enabled: !!accountId,
  })
}

/** 签发一把新口令：返回体里的 password 是明文，只显示一次，关掉就取不回来。 */
export function useIssueMailaccountPassword() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ accountId, data }: { accountId: string; data: MailaccountPasswordForm }) =>
      api.post<IssuedPassword>(`/mailaccounts/${accountId}/passwords`, data, silent),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

export function useRevokeMailaccountPassword() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ accountId, passwordId }: { accountId: string; passwordId: string }) =>
      api.del<{ revoked: boolean }>(`/mailaccounts/${accountId}/passwords/${passwordId}`, undefined, silent),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

/** ---- 别名（alias.go：AliasView{id,alias}，AliasForm{alias}，裸数组不分页） ---- */

export interface MailaccountAlias {
  id: string
  alias: string
}

/** 别名读的是本地台账，但同样静默：失败文案由抽屉就地显示。 */
export function useMailaccountAliases(accountId?: string) {
  return useQuery({
    queryKey: [...KEY, 'aliases', accountId ?? ''],
    queryFn: () => api.get<MailaccountAlias[]>(`/mailaccounts/${accountId}/aliases`, undefined, silent),
    enabled: !!accountId,
  })
}

/** 新增：后端先把全量别名推上游，推成功才落台账，所以上游挂了这里就报错。 */
export function useAddMailaccountAlias() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ accountId, alias }: { accountId: string; alias: string }) =>
      api.post<MailaccountAlias>(`/mailaccounts/${accountId}/aliases`, { alias }, silent),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

export function useDeleteMailaccountAlias() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ accountId, aliasId }: { accountId: string; aliasId: string }) =>
      api.del<{ deleted: boolean }>(`/mailaccounts/${accountId}/aliases/${aliasId}`, undefined, silent),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

/** 后端 message 优先（未配置邮件服务等提示只有后端知道）；拿不到才用本地兜底文案。 */
export function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback
  if (e instanceof Error) return e.message || fallback
  return fallback
}

/** 503 = 邮件服务未配置或上游不可用（框架把 code 设成与 HTTP 状态同值）。 */
export function isServiceUnavailable(e: unknown): boolean {
  return e instanceof ApiError && e.code === 503
}
