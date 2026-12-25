import { expect, test } from 'vitest'
import type { TokenCheck } from '../src/auth/check-tokens.ts'
import { parseRefreshArgs, sitesDueForLogin, tokenNeedsRefresh } from '../src/auth/refresh-tokens.ts'

test('refresh runs once by default and accepts the scheduled invocation', () => {
  expect(parseRefreshArgs([]).watch).toBe(false)
  expect(parseRefreshArgs(['--once', '--lead-minutes', '720'])).toMatchObject({ watch: false, leadMs: 43_200_000 })
  expect(parseRefreshArgs(['--interval-minutes', '2']).watch).toBe(false)
})

test('refresh requires explicit watch mode and rejects conflicting flags', () => {
  expect(parseRefreshArgs(['--watch'])).toMatchObject({ watch: true, intervalMs: 600_000 })
  expect(parseRefreshArgs(['--watch', '--interval-minutes', '2']).intervalMs).toBe(120_000)
  expect(() => parseRefreshArgs(['--once', '--watch'])).toThrow('不能同时使用')
})

function tokenExpiringIn(msFromNow: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + msFromNow) / 1000) })).toString('base64url')
  return `aaa.${payload}.ccc`
}

function check(status: TokenCheck['status']): TokenCheck {
  return { site: 'idh166.com', envKey: 'IDH166_AUTH_TOKEN', status, detail: '' }
}

test('a rejected, missing, or soon-expiring token is due for login', () => {
  const now = Date.now()
  const soon = tokenExpiringIn(10 * 60_000)
  const later = tokenExpiringIn(2 * 60 * 60_000)
  expect(tokenNeedsRefresh(undefined, 'missing', now, 30 * 60_000)).toBe(true)
  expect(tokenNeedsRefresh(soon, 'rejected', now, 30 * 60_000)).toBe(true)
  expect(tokenNeedsRefresh(soon, 'valid', now, 30 * 60_000)).toBe(true)
  expect(tokenNeedsRefresh(later, 'valid', now, 30 * 60_000)).toBe(false)
  expect(tokenNeedsRefresh(soon, 'unreachable', now, 30 * 60_000)).toBe(false)
  expect(tokenNeedsRefresh(tokenExpiringIn(-1000), 'unreachable', now, 30 * 60_000)).toBe(true)
})

test('sitesDueForLogin returns only the sites that need a new token', () => {
  const now = Date.now()
  const entries = [
    { site: 'idh166.com', envKey: 'IDH166_AUTH_TOKEN', token: tokenExpiringIn(5 * 60_000) },
    { site: 'yq141.com', envKey: 'YQ141_AUTH_TOKEN', token: tokenExpiringIn(3 * 60 * 60_000) },
  ]
  const checks = [check('valid'), { ...check('valid'), site: 'yq141.com', envKey: 'YQ141_AUTH_TOKEN' }]
  expect(sitesDueForLogin(entries, checks, now, 30 * 60_000)).toEqual(['idh166.com'])
})
