import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const ARCHIVE_LOCK_FILE = '.archive.lock'
const STALE_MS = 12 * 60 * 60 * 1000

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function lockIsStale(file: string): Promise<boolean> {
  let modified = 0
  try {
    modified = (await fs.stat(file)).mtimeMs
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return true
    throw error
  }
  let pid: number | undefined
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { pid?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0)
      pid = parsed.pid
  }
  catch {
    pid = undefined
  }
  if (pid !== undefined)
    return !processAlive(pid)
  return Date.now() - modified > STALE_MS
}

/** 同一份归档的抓取、发布、删除和墓碑清理共用这把锁。持有者退出后，残留锁可以按 pid 回收。 */
export async function withArchiveLock<T>(root: string, body: () => Promise<T>, timeoutMs = 12 * 60 * 60 * 1000): Promise<T> {
  const directory = path.resolve(root)
  await fs.mkdir(directory, { recursive: true })
  const file = path.join(directory, ARCHIVE_LOCK_FILE)
  const started = Date.now()
  // SQLite 的写锁由操作系统在进程退出时释放，数据库文件必须保留。
  const guard = new DatabaseSync(file + '.sqlite')
  try {
    for (;;) {
      try {
        guard.exec('BEGIN IMMEDIATE')
        break
      }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5)
          throw error
        if (Date.now() - started >= timeoutMs)
          throw new Error('归档正在写入，请稍后再试')
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
    return await withOwnerFile(file, started, timeoutMs, body)
  }
  finally {
    guard.close()
  }
}

// 在数据库写锁内处理旧版 PID 文件，仍可识别升级前启动的任务。
async function withOwnerFile<T>(file: string, started: number, timeoutMs: number, body: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      const handle = await fs.open(file, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
      }
      finally {
        await handle.close()
      }
      break
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw error
      if (await lockIsStale(file)) {
        await fs.rm(file, { force: true })
        continue
      }
      if (Date.now() - started > timeoutMs)
        throw new Error('归档正在写入，请稍后再试')
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }
  try {
    return await body()
  }
  finally {
    await fs.rm(file, { force: true })
  }
}
