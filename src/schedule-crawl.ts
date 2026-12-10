import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { registerDailyTask, removeDailyTask, showDailyTask } from './windows-daily-task.ts'

export const CRAWL_TASK_NAME = 'idh-crawl-incremental'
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
  return fileURLToPath(new URL('..', import.meta.url))
}

export function parseScheduleArgs(argv: string[]): { run: boolean, remove: boolean, show: boolean, help: boolean, clock: DailyClock } {
  let run = false
  let remove = false
  let show = false
  let help = false
  let hour = 9
  let minute = 0
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--run')
      run = true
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
  return { run, remove, show, help, clock: { hour, minute } }
}

async function installTask(clock: DailyClock): Promise<void> {
  const root = projectRoot()
  const starts = twiceDailyRuns(new Date(), clock)
  const next = await registerDailyTask({
    taskName: CRAWL_TASK_NAME,
    description: '每隔 12 小时执行增量归档，等同 just crawl-incremental',
    root,
    entryScript: path.join(root, 'src', 'schedule-crawl.ts'),
    boundaries: starts.map(taskBoundary),
    executionHours: 12,
  })
  console.log(`已登记计划任务 ${CRAWL_TASK_NAME}`)
  console.log(`每隔 12 小时执行，前两次为 ${starts.map(formatShanghai).join('、')}（北京时间）`)
  console.log(`计划任务下次运行: ${next}`)
  console.log('执行内容与 just crawl-incremental 相同。日志追加到 data/schedule-crawl.log')
  console.log('用户未登录时任务不会启动。错过触发时刻后，下次登录会补跑。')
}

async function showTask(): Promise<void> {
  console.log(await showDailyTask(CRAWL_TASK_NAME))
}

async function removeTask(): Promise<void> {
  await removeDailyTask(CRAWL_TASK_NAME)
  console.log(`已删除计划任务 ${CRAWL_TASK_NAME}`)
}

async function runCrawl(): Promise<number> {
  const root = projectRoot()
  const logPath = path.join(root, 'data', 'schedule-crawl.log')
  await mkdir(path.dirname(logPath), { recursive: true })
  const log = createWriteStream(logPath, { flags: 'a' })
  const stamp = new Date().toISOString()
  log.write(`\n[${stamp}] 开始 just crawl-incremental\n`)
  const child = spawn(process.execPath, [path.join(root, 'src', 'cli.ts'), '--incremental', '--out', 'data'], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const write = (chunk: Buffer) => {
    process.stdout.write(chunk)
    log.write(chunk)
  }
  child.stdout.on('data', write)
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk)
    log.write(chunk)
  })
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', status => resolve(status ?? 1))
  })
  log.write(`[${new Date().toISOString()}] 结束 exit=${code}\n`)
  await new Promise((resolve, reject) => {
    log.end(() => resolve(undefined))
    log.on('error', reject)
  })
  return code
}

async function main(): Promise<void> {
  const options = parseScheduleArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run schedule-crawl -- [--run] [--show] [--remove] [--hour 9] [--minute 0]')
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
    process.exitCode = await runCrawl()
    return
  }
  await installTask(options.clock)
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : '登记增量归档定时任务失败')
    process.exitCode = 1
  })
