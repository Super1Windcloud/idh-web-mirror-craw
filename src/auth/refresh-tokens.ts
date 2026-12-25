import { existsSync } from 'node:fs'
import process from 'node:process'
import { checkAuthToken, formatTokenCheck, type TokenCheck, tokenExpiresAtMs } from './check-tokens.ts'
import { PREFLIGHT_TIMEOUT_MS } from './preflight.ts'
import { hasSiteLogin, loginSites, siteAuthEntries } from './login.ts'

const MINUTE = 60_000

export function tokenNeedsRefresh(token: string | undefined, status: TokenCheck['status'], now: number, leadMs: number): boolean {
  if (!token || status === 'missing' || status === 'rejected')
    return true
  const expiresAt = tokenExpiresAtMs(token)
  if (expiresAt === undefined)
    return false
  return expiresAt <= now || (status !== 'unreachable' && expiresAt - now <= leadMs)
}

export function sitesDueForLogin(entries: ReturnType<typeof siteAuthEntries>, checks: TokenCheck[], now: number, leadMs: number): string[] {
  return entries.flatMap((entry, index) => {
    const check = checks[index]
    if (!check || !tokenNeedsRefresh(entry.token, check.status, now, leadMs))
      return []
    return [entry.site]
  })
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

export function parseRefreshArgs(argv: string[]) {
  let watch = false
  let once = false
  let leadMinutes = 30
  let intervalMinutes = 10
  let help = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--once')
      once = true
    else if (arg === '--watch')
      watch = true
    else if (arg === '--help' || arg === '-h')
      help = true
    else if (arg === '--lead-minutes')
      leadMinutes = Number(argv[++index])
    else if (arg === '--interval-minutes')
      intervalMinutes = Number(argv[++index])
    else
      throw new Error(`未知参数 ${arg}`)
  }
  if (once && watch)
    throw new Error('--once 和 --watch 不能同时使用')
  if (!Number.isFinite(leadMinutes) || leadMinutes < 0)
    throw new Error('--lead-minutes 必须是非负数字')
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0)
    throw new Error('--interval-minutes 必须是正数')
  return { watch, leadMs: leadMinutes * MINUTE, intervalMs: intervalMinutes * MINUTE, help }
}

async function sleep(ms: number, shouldStop: () => boolean): Promise<void> {
  const step = 500
  let left = ms
  while (left > 0 && !shouldStop()) {
    await new Promise(resolve => setTimeout(resolve, Math.min(step, left)))
    left -= step
  }
}

async function refreshDue(sites: string[]): Promise<void> {
  for (const site of sites) {
    if (!hasSiteLogin(site))
      throw new Error(`[${site}] 缺少登录账号或密码，无法重新登录`)
  }
  const updated = await loginSites(sites)
  for (const entry of siteAuthEntries()) {
    const token = updated.get(entry.site)
    if (token)
      process.env[entry.envKey] = token
  }
}

async function main(): Promise<void> {
  const options = parseRefreshArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run refresh-tokens -- [--once | --watch] [--lead-minutes 30] [--interval-minutes 10]')
    console.log('默认检查一次。--watch 持续检查，按 Ctrl+C 停止。')
    return
  }
  loadEnvFile()
  let stopping = false
  if (options.watch) {
    const stop = () => { stopping = true }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  }
  do {
    const entries = siteAuthEntries()
    const checks = await Promise.all(entries.map(entry => checkAuthToken(entry, fetch, PREFLIGHT_TIMEOUT_MS)))
    for (const check of checks)
      console.log(`[refresh] ${formatTokenCheck(check)}`)
    const due = sitesDueForLogin(entries, checks, Date.now(), options.leadMs)
    if (due.length > 0) {
      console.log(`[refresh] 重新登录 ${due.join(', ')}`)
      await refreshDue(due)
    }
    else if (checks.some(check => check.status === 'unreachable')) {
      console.warn('[refresh] 部分登录态未能验证，保留现有 token')
    }
    else {
      console.log('[refresh] 无需登录')
    }
    if (!options.watch || stopping)
      break
    console.log(`[refresh] ${options.intervalMs / MINUTE} 分钟后再次检查，按 Ctrl+C 停止`)
    await sleep(options.intervalMs, () => stopping)
  } while (!stopping)
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'token 刷新失败')
    process.exitCode = 1
  })
