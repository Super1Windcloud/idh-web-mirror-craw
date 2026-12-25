import { existsSync } from 'node:fs'
import process from 'node:process'
import { siteAuthEntries } from './login.ts'
import { PREFLIGHT_TIMEOUT_MS, waitForPreflightRetry } from './preflight.ts'
import { networkErrorMessage } from '../shared/network-error.ts'

export interface TokenCheck {
  site: string
  envKey: string
  status: 'valid' | 'missing' | 'rejected' | 'unreachable'
  detail: string
}

export async function assertTokensUsable(entries: ReturnType<typeof siteAuthEntries>, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!entries.length) return
  for (let attempt = 0; ; attempt++) {
    const checks = await Promise.all(entries.map(entry => checkAuthToken(entry, fetchImpl, PREFLIGHT_TIMEOUT_MS)))
    const invalid = checks.find(check => check.status === 'missing' || check.status === 'rejected')
    if (invalid)
      throw new Error(`[${invalid.site}] 登录态不可用（${invalid.detail}）。请在交互终端运行 npm run refresh-tokens`)
    if (checks.some(check => check.status === 'valid')) return
    const reason = checks.map(check => `[${check.site}] ${check.detail}`).join('，')
    if (!await waitForPreflightRetry(attempt, '全部站点预检不可达：' + reason))
      throw new Error(`全部站点预检不可达，停止本轮抓取（${attempt + 1} 次）：${reason}`)
  }
}

export function formatTokenCheck(check: TokenCheck): string {
  const label = check.status === 'valid' ? '可用' : check.status === 'unreachable' ? '无法验证' : '不可用'
  return `[${check.site}] ${check.envKey} ${label}（${check.detail}）`
}

export async function checkAuthToken(input: {
  site: string
  envKey: string
  token: string | undefined
}, fetchImpl: typeof fetch = fetch, timeoutMs = 20_000): Promise<TokenCheck> {
  const base = { site: input.site, envKey: input.envKey }
  if (!input.token)
    return { ...base, status: 'missing', detail: '未设置' }

  const expiresAt = tokenExpiresAtMs(input.token)
  let expiryText = ''
  if (expiresAt !== undefined) {
    const time = formatExpiry(expiresAt)
    if (expiresAt <= Date.now()) return { ...base, status: 'rejected', detail: `JWT 已于 ${time} 到期` }
    expiryText = `，JWT 到期 ${time}`
  }
  try {
    const response = await fetchImpl(new URL('/api/app/user/userInfo', `https://${input.site}`), {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', token: input.token },
    })
    if (response.status === 401)
      return { ...base, status: 'rejected', detail: `HTTP 401${expiryText}` }
    const text = await response.text()
    if (!response.ok)
      return { ...base, status: 'unreachable', detail: `HTTP ${response.status}${expiryText}` }
    let body: { code?: unknown } | null = null
    try {
      body = JSON.parse(text) as { code?: unknown }
    }
    catch {
      return { ...base, status: 'unreachable', detail: `响应不是 JSON${expiryText}` }
    }
    const code = String(body?.code)
    if (code === '0')
      return { ...base, status: 'valid', detail: `user/userInfo code 0${expiryText}` }
    if (code === '401' || code === '420')
      return { ...base, status: 'rejected', detail: `API code ${code}${expiryText}` }
    return { ...base, status: 'unreachable', detail: `API code ${code.replaceAll(input.token, '[redacted]')}${expiryText}` }
  }
  catch (error) {
    return { ...base, status: 'unreachable', detail: networkErrorMessage(error, input.token) + expiryText }
  }
}

export function tokenExpiresAtMs(token: string): number | undefined {
  const payload = token.split('.')[1]
  if (!payload || token.split('.').length < 3)
    return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp))
      return undefined
    const ms = claims.exp * 1000
    return Number.isFinite(new Date(ms).getTime()) ? ms : undefined
  }
  catch {
    return undefined
  }
}

function formatExpiry(expiresAt: number): string {
  const when = new Date(expiresAt)
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(when)
}

function loadEnvFile(): void {
  if (!existsSync('.env'))
    return
  try {
    process.loadEnvFile('.env')
  }
  catch {
    // 忽略损坏的 .env，改用已经存在的进程环境变量
  }
}

async function main(): Promise<void> {
  loadEnvFile()
  let failed = false
  for (const entry of siteAuthEntries()) {
    const check = await checkAuthToken(entry)
    console.log(formatTokenCheck(check))
    if (check.status !== 'valid')
      failed = true
  }
  if (failed)
    process.exitCode = 1
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'token 校验失败')
    process.exitCode = 1
  })
