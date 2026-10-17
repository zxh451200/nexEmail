import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/framework/request/http'

/** 密钥类字段 GET 时若已设置则返回该占位符；保存时仍为占位符则保持原值 */
export const SECRET_MASK = '********'

export interface SiteSettings {
  siteName: string
  logoUrl: string
  copyright: string
  defaultLanguage: string
  watermark: boolean
}

export interface CacheSettings {
  type: 'memory' | 'valkey'
  address: string
  password: string
}

export interface StorageSettings {
  type: 'local' | 's3'
  endpoint: string
  bucket: string
  region: string
  accessKey: string
  secretKey: string
}

export interface AiSettings {
  enabled: boolean
  baseUrl: string
  apiKey: string
  model: string
  timeoutSec: number
}

export type SmsProvider = 'none' | 'aliyun' | 'tencent' | 'log'

export interface SmsSettings {
  provider: SmsProvider
  accessKey: string
  secretKey: string
  signName: string
  templateCode: string
}

export interface OAuthProvider {
  enabled: boolean
  clientId: string
  clientSecret: string
  /** 仅 OIDC */
  issuer?: string
}

export const PROVIDER_KEYS = ['wecom', 'dingtalk', 'feishu', 'google', 'github', 'oidc'] as const
export type ProviderKey = (typeof PROVIDER_KEYS)[number]

export interface AuthSettings {
  account: boolean
  phone: boolean
  providers: Record<ProviderKey, OAuthProvider>
  matchBy: 'phone' | 'email' | 'employeeNo'
  autoCreate: boolean
  /** 逗号分隔 */
  allowedDomains: string
  proxy: string
}

/** select 的值都是字符串 */
export interface SecuritySettings {
  /** 连续密码错误几次后锁定 */
  maxAttempts: string
  /** 锁定分钟数 */
  lockMinutes: string
}

export const ATTEMPT_OPTIONS = ['3', '5', '10'] as const
export const LOCK_MINUTE_OPTIONS = ['5', '15', '30', '60'] as const

export interface AllSettings {
  site: SiteSettings
  security: SecuritySettings
  cache: CacheSettings
  storage: StorageSettings
  ai: AiSettings
  sms: SmsSettings
  auth: AuthSettings
}

export type SectionKey = keyof AllSettings

export interface PublicSettings {
  siteName: string
  logoUrl: string
  copyright: string
  watermark: boolean
}

export interface TestResult {
  ok: boolean
  /** 失败原因（i18n key 后缀，见 settings.test.reason.*） */
  reason?: string
}

const KEY = ['settings'] as const

export function useSettings() {
  return useQuery({ queryKey: [...KEY, 'all'], queryFn: () => api.get<AllSettings>('/settings') })
}

/** 无需权限的公开站点信息 */
export function usePublicSettings() {
  return useQuery({
    queryKey: [...KEY, 'public'],
    queryFn: () => api.get<PublicSettings>('/settings/public'),
    staleTime: 60 * 1000,
  })
}

export function useSaveSection() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ section, body }: { section: SectionKey; body: AllSettings[SectionKey] }) =>
      api.put<AllSettings[SectionKey]>(`/settings/${section}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

export function useTestSection() {
  return useMutation({
    mutationFn: ({ section, body }: { section: SectionKey; body: AllSettings[SectionKey] }) =>
      api.post<TestResult>(`/settings/${section}/test`, body),
  })
}
