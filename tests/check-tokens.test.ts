import { expect, test } from 'vitest'
import { assertTokensUsable, checkAuthToken, formatTokenCheck } from '../src/auth/check-tokens.ts'

const entry = { site: 'idh166.com', envKey: 'IDH166_AUTH_TOKEN', token: 'secret-token-value' }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('missing token is reported without a request', async () => {
  const check = await checkAuthToken({ ...entry, token: undefined }, (() => {
    throw new Error('should not fetch')
  }) as typeof fetch)
  expect(check.status).toBe('missing')
  expect(formatTokenCheck(check)).toBe('[idh166.com] IDH166_AUTH_TOKEN 不可用（未设置）')
})

test('code 0 marks the token valid and sends it only as the token header', async () => {
  let header = ''
  const check = await checkAuthToken(entry, (async (_url, init) => {
    header = new Headers(init?.headers).get('token') ?? ''
    return jsonResponse({ code: 0, result: { uid: 1 } })
  }) as typeof fetch)
  expect(header).toBe(entry.token)
  expect(check.status).toBe('valid')
  expect(formatTokenCheck(check)).not.toContain(entry.token)
})

test('API 401 and 420 reject the token', async () => {
  for (const code of [401, 420]) {
    const check = await checkAuthToken(entry, (async () => jsonResponse({ code })) as typeof fetch)
    expect(check.status).toBe('rejected')
    expect(check.detail).toContain(`API code ${code}`)
  }
})

test('HTTP 401 rejects the token', async () => {
  const check = await checkAuthToken(entry, (async () => new Response('no', { status: 401 })) as typeof fetch)
  expect(check.status).toBe('rejected')
  expect(check.detail).toContain('HTTP 401')
})

test('expired JWT claims are summarized without the token', async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1, sub: 'secret-token-value' })).toString('base64url')
  const token = `aaa.${payload}.secret-token-value`
  const check = await checkAuthToken({ ...entry, token }, (async () => jsonResponse({ code: 420 })) as typeof fetch)
  expect(check.status).toBe('rejected')
  expect(check.detail).toContain('JWT 已于')
  expect(formatTokenCheck(check)).not.toContain(token)
  expect(formatTokenCheck(check)).not.toContain('secret-token-value')
})

test('request failures stay unreachable and do not echo the token', async () => {
  const check = await checkAuthToken(entry, (async () => {
    throw new Error(`connect ${entry.token}`)
  }) as typeof fetch)
  expect(check.status).toBe('unreachable')
  expect(check.detail).toContain('[redacted]')
  expect(formatTokenCheck(check)).not.toContain(entry.token)
})

test('assertTokensUsable blocks a missing or rejected token and allows an unreachable site', async () => {
  await expect(assertTokensUsable([{ ...entry, token: undefined }])).rejects.toThrow('npm run refresh-tokens')
  await expect(assertTokensUsable([entry], (async () => jsonResponse({ code: 401 })) as typeof fetch)).rejects.toThrow('npm run refresh-tokens')
  await assertTokensUsable([entry], (async () => {
    throw new Error('offline')
  }) as typeof fetch)
})
