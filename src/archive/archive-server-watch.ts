import { spawn, type ChildProcess } from 'node:child_process'
import { watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

export interface ServerWatch {
  done: Promise<number>
  stop: () => void
}

// node --watch stays alive after the server process is killed. This supervisor
// restarts only for source edits, and exits when the server exits on its own.
export function watchServer(options: {
  args: string[]
  cwd?: string
  files?: readonly string[]
  env?: NodeJS.ProcessEnv
}): ServerWatch {
  const cwd = options.cwd ?? process.cwd()
  let child = spawnChild(options.args, cwd, options.env)
  let restarting = false
  let settled = false
  let stopRequested = false
  let restartTimer: ReturnType<typeof setTimeout> | undefined
  let resolveDone: (code: number) => void = () => {}
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve
  })

  const finish = (code: number): void => {
    if (settled)
      return
    settled = true
    clearTimeout(restartTimer)
    for (const watcher of watchers)
      watcher.close()
    resolveDone(code)
  }

  const onExit = (code: number | null): void => {
    if (settled)
      return
    if (restarting && !stopRequested) {
      restarting = false
      child = spawnChild(options.args, cwd, options.env)
      child.on('exit', onExit)
      return
    }
    if (child.exitCode === null && child.signalCode === null)
      killChild(child)
    finish(stopRequested ? 0 : code ?? 1)
  }

  child.on('exit', onExit)

  const scheduleRestart = (): void => {
    if (settled || stopRequested)
      return
    clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      if (settled || stopRequested)
        return
      restarting = true
      killChild(child)
    }, 150)
  }

  const watchers: FSWatcher[] = []
  for (const file of options.files ?? []) {
    const watcher = watch(file, scheduleRestart)
    watcher.on('error', () => {
      if (!settled)
        stop()
    })
    watchers.push(watcher)
  }

  function stop(): void {
    if (settled)
      return
    stopRequested = true
    clearTimeout(restartTimer)
    if (child.exitCode !== null || child.signalCode !== null) {
      finish(0)
      return
    }
    killChild(child)
  }

  return { done, stop }
}

function spawnChild(args: string[], cwd: string, env: NodeJS.ProcessEnv | undefined): ChildProcess {
  return spawn(process.execPath, args, {
    cwd,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
}

function killChild(child: ChildProcess): void {
  const pid = child.pid
  if (!pid)
    return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  child.kill('SIGTERM')
}

async function main(): Promise<void> {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const entry = fileURLToPath(new URL('./archive-server.ts', import.meta.url))
  const running = watchServer({
    args: [entry, ...process.argv.slice(2)],
    cwd: root,
    files: [
      entry,
      path.join(root, 'src/archive/archive.ts'),
      path.join(root, 'src/shared/atomic-file.ts'),
      path.join(root, 'src/archive/publication-stamp.ts'),
      path.join(root, 'src/incremental/incremental.ts'),
      path.join(root, 'src/archive/archive-lock.ts'),
      path.join(root, 'src/archive/content-similarity.ts'),
      path.join(root, 'src/archive/archive-builder-stamp.ts'),
      path.join(root, 'src/crawler/crawler.ts'),
      path.join(root, 'src/posts/deleted-posts.ts'),
      path.join(root, 'src/posts/post-list-change.ts'),
      path.join(root, 'src/archive/archive-template.html'),
    ],
  })
  process.on('SIGINT', () => running.stop())
  process.on('SIGTERM', () => running.stop())
  process.exitCode = await running.done
}

if (import.meta.main)
  await main()
