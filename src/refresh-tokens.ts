import { existsSync } from 'node:fs'
import process from 'node:process'
import { checkAuthToken, formatTokenCheck, type TokenCheck, tokenExpiresAtMs } from './check-tokens.ts'
import { hasSiteLogin, loginSites, siteAuthEntries } from './login.ts'

const MINUTE = 60_000

export function tokenNeedsRefresh(token: string | undefined, status: TokenCheck['status'], now: number, leadMs: number): boolean {
  if (status === 'unreachable')
    return false
  if (!token || status === 'missing' || status === 'rejected')
    return true
  const expiresAt = tokenExpiresAtMs(token)
  if (expiresAt === undefined)
    return false
  return expiresAt - now <= leadMs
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

function parseArgs(argv: string[]): { once: boolean, leadMs: number, intervalMs: number, help: boolean } {
  let once = false
  let leadMinutes = 30
  let intervalMinutes = 10
  let help = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--once')
      once = true
    else if (arg === '--help' || arg === '-h')
      help = true
    else if (arg === '--lead-minutes')
      leadMinutes = Number(argv[++index])
    else if (arg === '--interval-minutes')
      intervalMinutes = Number(argv[++index])
    else
      throw new Error(`未知参数 ${arg}`)
  }
  if (!Number.isFinite(leadMinutes) || leadMinutes < 0)
    throw new Error('--lead-minutes 必须是非负数字')
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0)
    throw new Error('--interval-minutes 必须是正数')
  return { once, leadMs: leadMinutes * MINUTE, intervalMs: intervalMinutes * MINUTE, help }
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
  if (!process.stdin.isTTY)
    throw new Error('重新登录需要在交互终端输入验证码。请运行 npm run refresh-tokens')
  const updated = await loginSites(sites)
  for (const entry of siteAuthEntries()) {
    const token = updated.get(entry.site)
    if (token)
      process.env[entry.envKey] = token
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run refresh-tokens -- [--once] [--lead-minutes 30] [--interval-minutes 10]')
    return
  }
  loadEnvFile()
  let stopping = false
  process.on('SIGINT', () => {
    stopping = true
  })
  process.on('SIGTERM', () => {
    stopping = true
  })
  do {
    const entries = siteAuthEntries()
    const checks: TokenCheck[] = []
    for (const entry of entries) {
      const check = await checkAuthToken(entry)
      checks.push(check)
      console.log(`[refresh] ${formatTokenCheck(check)}`)
    }
    const due = sitesDueForLogin(entries, checks, Date.now(), options.leadMs)
    if (due.length > 0) {
      console.log(`[refresh] 重新登录 ${due.join(', ')}`)
      await refreshDue(due)
    }
    if (options.once || stopping)
      break
    await sleep(options.intervalMs, () => stopping)
  } while (!stopping)
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'token 刷新失败')
    process.exitCode = 1
  })
