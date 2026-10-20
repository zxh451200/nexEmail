import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apiBasePath, stripApiBase } from './paths.ts'

test('相对 base：剥掉前缀，交给带 baseURL 的 axios', () => {
  assert.equal(stripApiBase('/api/v1/mail/jmap', '/api/v1'), '/mail/jmap')
  assert.equal(stripApiBase('/api/v1/mail/blob/a/b?type=t&name=n', '/api/v1'), '/mail/blob/a/b?type=t&name=n')
})

test('绝对 base（跨域部署）：判据是 pathname，不是原始字符串', () => {
  // 这条就是真机上踩到的坑：baseURL 写成绝对地址时旧实现匹配不上，拼出 /api/v1/api/v1/...
  assert.equal(stripApiBase('/api/v1/mail/jmap', 'https://api.example.com/api/v1'), '/mail/jmap')
  assert.equal(stripApiBase('http://127.0.0.1:18081/api/v1/mail/jmap', 'http://127.0.0.1:18081/api/v1'), '/mail/jmap')
})

test('session 自报的是带 origin 的绝对地址：只取 pathname+search 再剥前缀', () => {
  assert.equal(stripApiBase('https://mail.example/api/v1/mail/jmap', '/api/v1'), '/mail/jmap')
})

test('不带前缀的路径原样返回（mock 的 session 就是这种形状）', () => {
  assert.equal(stripApiBase('/mail/jmap', '/api/v1'), '/mail/jmap')
})

test('结尾斜杠与空串等边界', () => {
  assert.equal(apiBasePath('/api/v1/'), '/api/v1')
  assert.equal(apiBasePath('https://x.example/api/v1'), '/api/v1')
  assert.equal(apiBasePath(''), '/api/v1')
  assert.equal(apiBasePath(undefined), '/api/v1')
  assert.equal(stripApiBase('/api/v1', '/api/v1'), '/')
})

test('前缀按路径段匹配：/api/v10 不会被 /api/v1 吃掉', () => {
  assert.equal(stripApiBase('/api/v10/mail/jmap', '/api/v1'), '/api/v10/mail/jmap')
  assert.equal(stripApiBase('/api/v1x', '/api/v1'), '/api/v1x')
  assert.equal(stripApiBase('/api/v1/mail/jmap', '/api/v1'), '/mail/jmap')
})
