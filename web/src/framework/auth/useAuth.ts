import { create } from 'zustand'
import { clearPwaRuntimeCache } from '@/framework/pwa/register'
import { api, setUnauthorizedHandler, tokenStore } from '@/framework/request/http'
import type { AuthUser, LoginPayload, LoginResult } from './types'

interface AuthState {
  user: AuthUser | null
  token: string | null
  perms: string[]
  login: (payload: LoginPayload) => Promise<AuthUser>
  /** 第三方登录 / 绑定已有账号成功后，用服务端返回的令牌建立登录态 */
  setSession: (res: LoginResult) => AuthUser
  logout: () => Promise<void>
  fetchMe: () => Promise<AuthUser>
  reset: () => void
}

export const useAuth = create<AuthState>((set) => ({
  user: null,
  token: tokenStore.access,
  perms: [],
  login: async (payload) => {
    const res = await api.post<LoginResult>('/auth/login', payload)
    tokenStore.set(res.accessToken, res.refreshToken)
    set({ token: res.accessToken, user: res.user, perms: res.user.perms })
    return res.user
  },
  setSession: (res) => {
    tokenStore.set(res.accessToken, res.refreshToken)
    set({ token: res.accessToken, user: res.user, perms: res.user.perms })
    return res.user
  },
  logout: async () => {
    try {
      await api.post('/auth/logout', undefined, { silent: true })
    } catch {
      // 忽略：本地登录态照常清理
    }
    tokenStore.clear()
    clearPwaRuntimeCache()
    set({ token: null, user: null, perms: [] })
  },
  fetchMe: async () => {
    const user = await api.get<AuthUser>('/auth/me')
    set({ user, perms: user.perms, token: tokenStore.access })
    return user
  },
  reset: () => {
    tokenStore.clear()
    clearPwaRuntimeCache()
    set({ token: null, user: null, perms: [] })
  },
}))

setUnauthorizedHandler(() => useAuth.getState().reset())
