import { expect, test, vi } from 'vitest'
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
  const request = vi.fn(async () => jsonResponse({ code: 0 }))
  const check = await checkAuthToken({ ...entry, token }, request)
  expect(request).not.toHaveBeenCalled()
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

const other = { ...entry, site: 'yq141.com', envKey: 'YQ141_AUTH_TOKEN' }

test('preflight blocks a missing or rejected token but lets a reachable site proceed', async () => {
  await expect(assertTokensUsable([{ ...entry, token: undefined }])).rejects.toThrow('npm run refresh-tokens')
  await expect(assertTokensUsable([entry], (async () => jsonResponse({ code: 401 })) as typeof fetch)).rejects.toThrow('npm run refresh-tokens')
  await assertTokensUsable([entry, other], (async url => {
    if (String(url).includes(other.site)) return jsonResponse({ code: 0 })
    throw new Error('offline')
  }) as typeof fetch)
})

test('all sites offline stop after bounded retries with redacted nested errors', async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const request = vi.fn(async () => {
    const dns = Object.assign(new Error('lookup ' + entry.token), { code: 'ENOTFOUND' })
    throw new TypeError('fetch failed', { cause: new AggregateError([dns, new Error('Bearer private-key')]) })
  })
  try {
    const result = assertTokensUsable([entry, other], request).catch(error => error.message)
    await vi.advanceTimersByTimeAsync(1999)
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5000)
    expect(request).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    const message = await result
    expect(request).toHaveBeenCalledTimes(6)
    expect(message).toMatch(/停止本轮抓取.*idh166.com.*ENOTFOUND.*yq141.com.*ENOTFOUND/)
    expect(JSON.stringify([message, warn.mock.calls])).not.toMatch(/secret-token-value|private-key/)
  }
  finally {
    warn.mockRestore()
    vi.useRealTimers()
  }
})

test('preflight stops retrying when the only configured site recovers', async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const request = vi.fn(async () => jsonResponse({ code: 0 })).mockRejectedValueOnce(new Error('offline'))
  try {
    const result = assertTokensUsable([entry], request)
    await vi.advanceTimersByTimeAsync(2000)
    await result
    expect(request).toHaveBeenCalledTimes(2)
  }
  finally {
    warn.mockRestore()
    vi.useRealTimers()
  }
})
