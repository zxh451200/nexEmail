import { defineMock, mockError } from '@/framework/request/mock'

const FORGOT_CODE = '123456'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_RE = /^1\d{10}$/

function checkTarget(method: unknown, target: unknown) {
  const ok = method === 'email' ? EMAIL_RE.test(String(target ?? '')) : method === 'phone' ? PHONE_RE.test(String(target ?? '')) : false
  if (!ok) mockError(400, method === 'email' ? '邮箱格式不正确' : '手机号格式不正确')
}

defineMock([
  {
    method: 'POST',
    url: '/auth/forgot/send',
    handler: ({ body }) => {
      checkTarget(body?.method, body?.target)
      console.info(`[mock] Forgot-password code for ${body.target}: ${FORGOT_CODE}`)
      return { cooldown: 60 }
    },
  },
  {
    method: 'POST',
    url: '/auth/forgot/reset',
    handler: ({ body }) => {
      checkTarget(body?.method, body?.target)
      if (body?.code !== FORGOT_CODE) mockError(400, '验证码错误')
      if (!body?.newPassword) mockError(400, '新密码不能为空')
      return null
    },
  },
])
