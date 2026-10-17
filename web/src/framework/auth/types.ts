export interface AuthUser {
  id: string
  username: string
  nickname: string
  avatar?: string
  tenantId?: string
  roles: string[]
  perms: string[]
}

export type LoginType = 'password' | 'phone'

export interface LoginPayload {
  type: LoginType
  username?: string
  password?: string
  captcha?: string
  captchaKey?: string
  phone?: string
  code?: string
}

export interface LoginResult {
  accessToken: string
  refreshToken: string
  user: AuthUser
}

/** POST /auth/oauth/:provider/callback：登录成功 / 需要绑定已有账号 / 个人中心绑定完成 */
export type OAuthCallbackResult = LoginResult | { needBind: true; bindToken: string } | { bound: true; provider: string }

export interface AuthMethods {
  methods: LoginType[]
  providers: { key: string; name: string }[]
}

export interface CaptchaResult {
  key: string
  image: string
}
