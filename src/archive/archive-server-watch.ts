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
  let restarting = false
  let settled = false
  let stopRequested = false
  let restartTimer: ReturnType<typeof setTimeout> | undefined
  let resolveDone: (code: number) => void = () => {}
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve
  })
  const watchers: FSWatcher[] = []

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
      child = startChild()
      return
    }
    finish(stopRequested ? 0 : code ?? 1)
  }

  function startChild(): ChildProcess {
    const server = spawn(process.execPath, options.args, {
      cwd, env: options.env, stdio: 'inherit', windowsHide: true,
    })
    server.once('error', () => finish(1))
    server.once('exit', onExit)
    return server
  }

  const scheduleRestart = (): void => {
    if (settled || stopRequested)
      return
    clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      if (settled || stopRequested || restarting)
        return
      restarting = true
      child.kill()
    }, 150)
  }

  // Editors can replace the watched file on save. Watch its directory so that
  // later saves of the replacement file continue to trigger a restart.
  const fileKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name
  const directories = new Map<string, Set<string>>()
  for (const file of options.files ?? []) {
    const absolute = path.resolve(file)
    const directory = path.dirname(absolute)
    const names = directories.get(directory) ?? new Set<string>()
    names.add(fileKey(path.basename(absolute)))
    directories.set(directory, names)
  }
  let child: ChildProcess
  try {
    for (const [directory, names] of directories) {
      const watcher = watch(directory, (_event, filename) => {
        if (!filename || names.has(fileKey(filename))) scheduleRestart()
      })
      watcher.on('error', stop)
      watchers.push(watcher)
    }
    child = startChild()
  }
  catch (error) {
    finish(1)
    throw error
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
    child.kill()
  }

  return { done, stop }
}

async function main(): Promise<void> {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const entry = fileURLToPath(new URL('./archive-server.ts', import.meta.url))
  const running = watchServer({
    args: [entry, ...process.argv.slice(2)],
    cwd: root,
    files: [
      entry,
      path.join(root, 'src/archive/archive-favorites.ts'),
      path.join(root, 'src/schedule/schedule-log.ts'),
      path.join(root, 'src/archive/archive.ts'),
      path.join(root, 'src/archive/deleted-residue.ts'),
      path.join(root, 'src/shared/atomic-file.ts'),
      path.join(root, 'src/archive/publication-stamp.ts'),
      path.join(root, 'src/incremental/incremental.ts'),
      path.join(root, 'src/archive/archive-lock.ts'),
      path.join(root, 'src/archive/content-similarity.ts'),
      path.join(root, 'src/archive/archive-builder-stamp.ts'),
      path.join(root, 'src/crawler/crawler.ts'),
      path.join(root, 'src/crawler/list-response.ts'),
      path.join(root, 'src/posts/detail-files.ts'),
      path.join(root, 'src/crawler/staged-files.ts'),
      path.join(root, 'src/posts/deleted-posts.ts'),
      path.join(root, 'src/posts/deleted-content-key.ts'),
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
