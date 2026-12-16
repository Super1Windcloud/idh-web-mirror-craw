import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { siteAuthEntries } from '../auth/login.ts'
import { registerDailyTask, removeDailyTask, showDailyTask } from './windows-daily-task.ts'

export const CRAWL_TASK_NAME = 'idh-crawl-incremental'
export const SCHEDULE_TOKEN_LEAD_MINUTES = 12 * 60
const TIME_ZONE = 'Asia/Shanghai'

export interface DailyClock {
  hour: number
  minute: number
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

export function zonedParts(date: Date, timeZone = TIME_ZONE): ZonedParts {
  const bag: Record<string, string> = {}
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date))
    bag[part.type] = part.value
  let hour = Number(bag.hour)
  if (hour === 24)
    hour = 0
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour,
    minute: Number(bag.minute),
  }
}

export function zonedDateTime(year: number, month: number, day: number, hour: number, minute: number, timeZone = TIME_ZONE): Date {
  let utc = Date.UTC(year, month - 1, day, hour, minute, 0)
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = zonedParts(new Date(utc), timeZone)
    const delta = Date.UTC(year, month - 1, day, hour, minute) - Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
    if (delta === 0)
      return new Date(utc)
    utc += delta
  }
  return new Date(utc)
}

/** 指定时刻在下一个日历日的执行时间。 */
export function firstDailyRun(now: Date, clock: DailyClock, timeZone = TIME_ZONE): Date {
  const today = zonedParts(now, timeZone)
  const noon = zonedDateTime(today.year, today.month, today.day, 12, 0, timeZone)
  const tomorrow = zonedParts(new Date(noon.getTime() + 24 * 60 * 60 * 1000), timeZone)
  return zonedDateTime(tomorrow.year, tomorrow.month, tomorrow.day, clock.hour, clock.minute, timeZone)
}

/** 指定时刻下一次执行的时间。 */
export function nextDailyRun(now: Date, clock: DailyClock, timeZone = TIME_ZONE): Date {
  const today = zonedParts(now, timeZone)
  const todayRun = zonedDateTime(today.year, today.month, today.day, clock.hour, clock.minute, timeZone)
  if (todayRun.getTime() > now.getTime())
    return todayRun
  return firstDailyRun(now, clock, timeZone)
}

export function twiceDailyRuns(now: Date, clock: DailyClock): [Date, Date] {
  const first = nextDailyRun(now, clock)
  const second = nextDailyRun(now, { hour: (clock.hour + 12) % 24, minute: clock.minute })
  return first.getTime() < second.getTime() ? [first, second] : [second, first]
}

export function formatShanghai(date: Date): string {
  const parts = zonedParts(date)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`
}

export function taskBoundary(date: Date): string {
  return formatShanghai(date).replace(' ', 'T') + ':00+08:00'
}

function projectRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url))
}

export function scheduledRefreshArgs(root: string): string[] {
  return [path.join(root, 'src', 'auth', 'refresh-tokens.ts'), '--once', '--lead-minutes', String(SCHEDULE_TOKEN_LEAD_MINUTES)]
}

export function scheduledCrawlArgs(root: string, parallelSites: boolean, now = new Date()): string[] {
  return [path.join(root, 'src', 'cli.ts'), '--incremental', '--out', 'data',
    ...(parallelSites ? ['--parallel-sites'] : []), zonedParts(now).hour < 12 ? '--refresh-topic-baseline' : '--adaptive-topic-pages']
}

/** 计划任务继承到的环境可能带旧 token。删掉后，子进程从刚写回的 .env 重新加载。 */
export function envForCrawl(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env }
  for (const entry of siteAuthEntries())
    delete copy[entry.envKey]
  return copy
}

export function pathListFromProfile(output: string): string {
  return output.split(/\r?\n/).map(line => line.trim()).filter(line => line && line !== '---').join(path.delimiter)
}

export function mergeMissingPath(current: string | undefined, extra: string): string {
  const parts = (value: string | undefined) => (value ?? '').split(path.delimiter).map(part => part.trim()).filter(Boolean)
  const seen = new Set(parts(current).map(part => part.toLowerCase()))
  return [...parts(extra).filter(part => !seen.has(part.toLowerCase())), ...parts(current)].join(path.delimiter)
}

export function parseScheduleArgs(argv: string[]): { run: boolean, remove: boolean, show: boolean, help: boolean, parallelSites: boolean, clock: DailyClock } {
  let run = false
  let remove = false
  let show = false
  let help = false
  let parallelSites = false
  let hour = 9
  let minute = 0
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--run')
      run = true
    else if (arg === '--parallel-sites')
      parallelSites = true
    else if (arg === '--remove')
      remove = true
    else if (arg === '--show')
      show = true
    else if (arg === '--help' || arg === '-h')
      help = true
    else if (arg === '--hour')
      hour = Number(argv[++index])
    else if (arg === '--minute')
      minute = Number(argv[++index])
    else
      throw new Error(`未知参数 ${arg}`)
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23)
    throw new Error('--hour 必须是 0 到 23 的整数')
  if (!Number.isInteger(minute) || minute < 0 || minute > 59)
    throw new Error('--minute 必须是 0 到 59 的整数')
  const modes = [run, remove, show].filter(Boolean).length
  if (modes > 1)
    throw new Error('--run、--remove、--show 只能选一个')
  if (parallelSites && !run)
    throw new Error('--parallel-sites 需要与 --run 同时使用')
  return { run, remove, show, help, parallelSites, clock: { hour, minute } }
}

async function installTask(clock: DailyClock): Promise<void> {
  const root = projectRoot()
  const starts = twiceDailyRuns(new Date(), clock)
  const next = await registerDailyTask({
    taskName: CRAWL_TASK_NAME,
    description: '每隔 12 小时执行增量归档，并按话题覆盖情况减少重复分页',
    root,
    entryScript: path.join(root, 'src', 'schedule-crawl.ts'),
    boundaries: starts.map(taskBoundary),
    executionHours: 12,
  })
  console.log(`已登记计划任务 ${CRAWL_TASK_NAME}`)
  console.log(`每隔 12 小时执行，前两次为 ${starts.map(formatShanghai).join('、')}（北京时间）`)
  console.log(`计划任务下次运行: ${next}`)
  console.log('每次运行先检查 token。缺失、被拒绝或 12 小时内到期时，按 just login 重新登录并写回 .env，再执行增量归档。')
  console.log('日志追加到 data/schedule-crawl.log')
  console.log('用户未登录时任务不会启动。错过触发时刻后，下次登录会补跑。')
}

async function showTask(): Promise<void> {
  console.log(await showDailyTask(CRAWL_TASK_NAME))
}

async function removeTask(): Promise<void> {
  await removeDailyTask(CRAWL_TASK_NAME)
  console.log(`已删除计划任务 ${CRAWL_TASK_NAME}`)
}

function writeChunk(log: WriteStream, chunk: Buffer, error = false): void {
  if (error)
    process.stderr.write(chunk)
  else
    process.stdout.write(chunk)
  log.write(chunk)
}

function pipeChild(child: ChildProcess, log: WriteStream): Promise<number> {
  child.stdout?.on('data', (chunk: Buffer) => writeChunk(log, chunk))
  child.stderr?.on('data', (chunk: Buffer) => writeChunk(log, chunk, true))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', status => resolve(status ?? 1))
  })
}

function commandOnPath(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('where.exe', [name], { windowsHide: true, stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('close', code => resolve(code === 0))
  })
}

function profilePath(): Promise<string> {
  const script = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$user = [Environment]::GetEnvironmentVariable('Path','User')
$machine = [Environment]::GetEnvironmentVariable('Path','Machine')
[Console]::Out.WriteLine($user)
[Console]::Out.WriteLine('---')
[Console]::Out.WriteLine($machine)
`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const child = spawn('pwsh', ['-NoLogo', '-NoProfile', '-EncodedCommand', encoded], { windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0)
        reject(new Error((stderr || stdout).trim() || `pwsh 退出码 ${code}`))
      else
        resolve(stdout)
    })
  })
}

async function ensureGrokOnPath(log: (line: string) => void): Promise<void> {
  if (process.env.GROK_BIN?.trim() || await commandOnPath('grok'))
    return
  const output = await profilePath().catch(() => '')
  const merged = mergeMissingPath(process.env.PATH, pathListFromProfile(output))
  if (!merged || merged === (process.env.PATH ?? ''))
    return
  process.env.PATH = merged
  if (await commandOnPath('grok'))
    log('已从用户环境补上 grok 所在 PATH')
  else
    log('当前 PATH 找不到 grok。token 需要重新登录时请设置 GROK_BIN')
}

async function runCrawl(parallelSites: boolean): Promise<number> {
  const root = projectRoot()
  process.chdir(root)
  const logPath = path.join(root, 'data', 'schedule-crawl.log')
  await mkdir(path.dirname(logPath), { recursive: true })
  const log = createWriteStream(logPath, { flags: 'a' })
  const writeLine = (line: string) => {
    const text = `${line}\n`
    process.stdout.write(text)
    log.write(text)
  }
  let code = 1
  try {
    await ensureGrokOnPath(writeLine)
    writeLine(`[${new Date().toISOString()}] 检查 token，必要时执行 just login`)
    const refresh = spawn(process.execPath, scheduledRefreshArgs(root), {
      cwd: root,
      env: envForCrawl(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const refreshCode = await pipeChild(refresh, log)
    if (refreshCode !== 0) {
      code = refreshCode
      return code
    }
    const crawlArgs = scheduledCrawlArgs(root, parallelSites)
    writeLine(`[${new Date().toISOString()}] 开始 just crawl-incremental ${crawlArgs.slice(4).join(' ')}`)
    const crawl = spawn(process.execPath, crawlArgs, {
      cwd: root,
      env: envForCrawl(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    code = await pipeChild(crawl, log)
    return code
  }
  catch (error) {
    writeLine(error instanceof Error ? error.message : '增量归档失败')
    code = 1
    return code
  }
  finally {
    log.write(`[${new Date().toISOString()}] 结束 exit=${code}\n`)
    await new Promise((resolve, reject) => {
      log.end(() => resolve(undefined))
      log.on('error', reject)
    })
  }
}

export async function main(): Promise<void> {
  const options = parseScheduleArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run schedule-crawl -- [--run [--parallel-sites]] [--show] [--remove] [--hour 9] [--minute 0]')
    return
  }
  if (options.remove) {
    await removeTask()
    return
  }
  if (options.show) {
    await showTask()
    return
  }
  if (options.run) {
    process.exitCode = await runCrawl(options.parallelSites)
    return
  }
  await installTask(options.clock)
}
