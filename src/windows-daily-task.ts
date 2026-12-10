import { spawn } from 'node:child_process'
import process from 'node:process'

export interface DailyTaskRegistration {
  taskName: string
  description: string
  root: string
  entryScript: string
  boundaries: readonly string[]
  multipleInstances?: 'Queue' | 'IgnoreNew'
  executionHours: number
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

export function registerDailyTask(task: DailyTaskRegistration): Promise<string> {
  if (!Number.isInteger(task.executionHours) || task.executionHours < 1 || task.executionHours > 72)
    throw new Error('executionHours 必须是 1 到 72 的整数')
  const argument = psString(`${task.entryScript} --run`)
  const boundaries = task.boundaries.map(psString).join(', ')
  const command = `
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${psString(process.execPath)} -Argument ${argument} -WorkingDirectory ${psString(task.root)}
$triggers = foreach ($boundary in @(${boundaries})) {
  $trigger = New-ScheduledTaskTrigger -Daily -At ([DateTimeOffset]::Parse($boundary).LocalDateTime)
  $trigger.StartBoundary = $boundary
  $trigger
}
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances ${psString(task.multipleInstances ?? 'IgnoreNew')} -ExecutionTimeLimit (New-TimeSpan -Hours ${task.executionHours})
Register-ScheduledTask -TaskName ${psString(task.taskName)} -Description ${psString(task.description)} -Action $action -Trigger $triggers -Settings $settings -Force | Out-Null
Get-ScheduledTaskInfo -TaskName ${psString(task.taskName)} | ForEach-Object { $_.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') }
`
  return runPowerShell(command)
}

export function showDailyTask(taskName: string): Promise<string> {
  return runPowerShell(`
$ErrorActionPreference = 'Stop'
$info = Get-ScheduledTaskInfo -TaskName ${psString(taskName)}
$task = Get-ScheduledTask -TaskName ${psString(taskName)}
'{0} state={1} next={2}' -f $task.TaskName, $task.State, $info.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss')
`)
}

export function removeDailyTask(taskName: string): Promise<string> {
  return runPowerShell(`Unregister-ScheduledTask -TaskName ${psString(taskName)} -Confirm:$false`)
}
