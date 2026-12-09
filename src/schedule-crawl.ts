import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

export const CRAWL_TASK_NAME = 'idh-crawl-incremental'
const TIME_ZONE = 'Asia/Shanghai'

interface Clock {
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

/** 注册时刻的「明天」09:00。当天即使还没到 9 点也不跑。 */
export function firstDailyRun(now: Date, clock: Clock, timeZone = TIME_ZONE): Date {
  const today = zonedParts(now, timeZone)
  const noon = zonedDateTime(today.year, today.month, today.day, 12, 0, timeZone)
  const tomorrow = zonedParts(new Date(noon.getTime() + 24 * 60 * 60 * 1000), timeZone)
  return zonedDateTime(tomorrow.year, tomorrow.month, tomorrow.day, clock.hour, clock.minute, timeZone)
}

export function formatShanghai(date: Date): string {
  const parts = zonedParts(date)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`
}

export function taskBoundary(date: Date): string {
  return formatShanghai(date).replace(' ', 'T') + ':00'
}

function projectRoot(): string {
  return fileURLToPath(new URL('..', import.meta.url))
}

function parseArgs(argv: string[]): { run: boolean, remove: boolean, show: boolean, help: boolean, clock: Clock } {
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

function psString(value: string): string {
  return `'${value.replaceAll('\'', '\'\'')}'`
}

function runPowerShell(script: string): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const child = spawn('pwsh', ['-NoLogo', '-NoProfile', '-EncodedCommand', encoded], { windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0)
        reject(new Error((stderr || stdout).trim() || `pwsh 退出码 ${code}`))
      else
        resolve(stdout.trim())
    })
  })
}

async function installTask(clock: Clock): Promise<void> {
  const root = projectRoot()
  const start = firstDailyRun(new Date(), clock)
  const boundary = taskBoundary(start)
  const script = path.join(root, 'src', 'schedule-crawl.ts')
  const argument = psString(`${script} --run`)
  const command = `
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${psString(process.execPath)} -Argument ${argument} -WorkingDirectory ${psString(root)}
$trigger = New-ScheduledTaskTrigger -Daily -At ${psString(boundary)}
$trigger.StartBoundary = ${psString(boundary)}
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 12)
Register-ScheduledTask -TaskName ${psString(CRAWL_TASK_NAME)} -Description '每天 09:00 执行增量归档，等同 just crawl-incremental' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Get-ScheduledTaskInfo -TaskName ${psString(CRAWL_TASK_NAME)} | ForEach-Object { $_.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') }
`
  const next = await runPowerShell(command)
  console.log(`已登记计划任务 ${CRAWL_TASK_NAME}`)
  console.log(`首次执行: ${formatShanghai(start)}（北京时间），之后每天 ${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`)
  console.log(`计划任务下次运行: ${next}`)
  console.log('执行内容与 just crawl-incremental 相同。日志追加到 data/schedule-crawl.log')
  console.log('用户未登录时任务不会启动；错过 09:00 后，下次登录会补跑。')
}

async function showTask(): Promise<void> {
  const output = await runPowerShell(`
$ErrorActionPreference = 'Stop'
$info = Get-ScheduledTaskInfo -TaskName ${psString(CRAWL_TASK_NAME)}
$task = Get-ScheduledTask -TaskName ${psString(CRAWL_TASK_NAME)}
'{0} state={1} next={2}' -f $task.TaskName, $task.State, $info.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss')
`)
  console.log(output)
}

async function removeTask(): Promise<void> {
  await runPowerShell(`Unregister-ScheduledTask -TaskName ${psString(CRAWL_TASK_NAME)} -Confirm:$false`)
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
  const options = parseArgs(process.argv.slice(2))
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
