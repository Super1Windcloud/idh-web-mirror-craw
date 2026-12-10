import { existsSync } from 'node:fs'
import process from 'node:process'
import { siteAuthEntries } from './login.ts'

export interface TokenCheck {
  site: string
  envKey: string
  status: 'valid' | 'missing' | 'rejected' | 'unreachable'
  detail: string
}

export async function assertTokensUsable(entries: Array<{ site: string, envKey: string, token: string | undefined }>, fetchImpl: typeof fetch = fetch): Promise<void> {
  for (const entry of entries) {
    const check = await checkAuthToken(entry, fetchImpl)
    if (check.status === 'missing' || check.status === 'rejected')
      throw new Error(`[${entry.site}] 登录态不可用（${check.detail}）。请在交互终端运行 npm run refresh-tokens`)
  }
}

export function formatTokenCheck(check: TokenCheck): string {
  const label = check.status === 'valid' ? '可用' : '不可用'
  return `[${check.site}] ${check.envKey} ${label}（${check.detail}）`
}

export async function checkAuthToken(input: {
  site: string
  envKey: string
  token: string | undefined
}, fetchImpl: typeof fetch = fetch): Promise<TokenCheck> {
  const base = { site: input.site, envKey: input.envKey }
  if (!input.token)
    return { ...base, status: 'missing', detail: '未设置' }

  const expiry = jwtExpiry(input.token)
  const expiryText = expiry ? `，${expiry}` : ''
  try {
    const response = await fetchImpl(new URL('/api/app/user/userInfo', `https://${input.site}`), {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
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
    return { ...base, status: 'unreachable', detail: `API code ${code}${expiryText}` }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : '请求失败'
    return { ...base, status: 'unreachable', detail: redact(message, input.token) }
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
    return claims.exp * 1000
  }
  catch {
    return undefined
  }
}

function jwtExpiry(token: string): string | undefined {
  const expiresAt = tokenExpiresAtMs(token)
  if (expiresAt === undefined)
    return undefined
  const when = new Date(expiresAt)
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(when)
  return expiresAt <= Date.now() ? `JWT 已于 ${time} 到期` : `JWT 到期 ${time}`
}

function redact(message: string, token: string): string {
  return message.replaceAll(token, '[redacted]')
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
    console.error(error instanceof Error ? redact(error.message, '') : 'token 校验失败')
  })
