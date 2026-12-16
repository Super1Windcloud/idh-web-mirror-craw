import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { pinArchiveRoot } from '../incremental/incremental.ts'
import { recoverArchiveDeletion } from '../archive/archive.ts'
import { withArchiveLock } from '../archive/archive-lock.ts'
import { auditAndPruneDeletedRecords } from '../posts/deleted-content-key.ts'
import { cleanupArchiveUnlocked } from '../archive/cleanup-deleted.ts'
import { crawlWorkDir } from '../crawler/staged-files.ts'
import { formatShanghai, parseScheduleArgs, taskBoundary, twiceDailyRuns, type DailyClock } from './schedule-crawl.ts'
import { registerDailyTask, removeDailyTask, showDailyTask } from './windows-daily-task.ts'

export const DELETED_CONTENT_KEY_TASK = 'idh-deleted-content-key'

function projectRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url))
}

async function installTask(clock: DailyClock): Promise<void> {
  const root = projectRoot()
  const starts = twiceDailyRuns(new Date(), clock)
  const next = await registerDailyTask({
    taskName: DELETED_CONTENT_KEY_TASK,
    description: '每隔 12 小时核对删除记录和图片引用，清理孤立图片与失效清单',
    root,
    entryScript: path.join(root, 'src', 'schedule-deleted-content-key.ts'),
    boundaries: starts.map(taskBoundary),
    executionHours: 13,
    multipleInstances: 'Queue',
  })
  console.log(`已登记计划任务 ${DELETED_CONTENT_KEY_TASK}`)
  console.log(`每隔 12 小时执行，前两次为 ${starts.map(formatShanghai).join('、')}（北京时间）`)
  console.log(`计划任务下次运行: ${next}`)
  console.log('核对归档删除记录，移除无 contentKey 的旧记录，修复合并索引中的已删除版本，清理匹配副本、孤立图片和失效媒体清单行。')
  console.log('日志追加到 data/schedule-deleted-content-key.log')
  console.log('用户未登录时任务不会启动。错过触发时刻后，下次登录会补跑。')
}

export async function runScheduledAudit(archiveDir: string) {
  return withArchiveLock(crawlWorkDir(archiveDir), () => withArchiveLock(archiveDir, async () => {
    await recoverArchiveDeletion(archiveDir)
    return auditAndPruneDeletedRecords(archiveDir, async kept => {
      const residue = await cleanupArchiveUnlocked(archiveDir, kept, true, true)
      return { repaired: residue.repaired, residue, detailCopies: residue.detailFiles, jsonlCopies: residue.postRows }
    })
  }))
}

async function runPrune(): Promise<number> {
  const root = projectRoot()
  const archiveDir = await pinArchiveRoot(path.join(root, 'data'))
  const logPath = path.join(root, 'data', 'schedule-deleted-content-key.log')
  await mkdir(path.dirname(logPath), { recursive: true })
  const log = createWriteStream(logPath, { flags: 'a' })
  const write = (line: string) => {
    console.log(line)
    log.write(`${line}\n`)
  }
  write(`[${new Date().toISOString()}] 开始核对 deleted-posts.jsonl`)
  let code = 0
  try {
    const audit = await runScheduledAudit(archiveDir)
    write(`有效 ${audit.valid}，无法对照 ${audit.unverified}，对不上 ${audit.mismatched}，删除无 contentKey ${audit.removed.length}`)
    for (const post of audit.removed)
      write(`已删除 ${post.site}#${post.id}`)
    write(`清理详情 ${audit.detailCopies}，清理 posts.jsonl ${audit.jsonlCopies}，修复合并来源 ${audit.repaired}`)
    const { mediaFiles, orphanFiles, manifestRows, staleManifestRows, mediaBytes } = audit.residue
    write(`清理媒体 ${mediaFiles}（孤立图片 ${orphanFiles}），释放 ${mediaBytes} 字节，清理清单 ${manifestRows} 行（失效 ${staleManifestRows}）`)
    if (audit.rewritten)
      write('已写回 deleted-posts.jsonl')
  }
  catch (error) {
    code = 1
    write(error instanceof Error ? error.message : '核对删除记录失败')
  }
  write(`[${new Date().toISOString()}] 结束 exit=${code}`)
  await new Promise((resolve, reject) => {
    log.end(() => resolve(undefined))
    log.on('error', reject)
  })
  return code
}

export async function main(): Promise<void> {
  const options = parseScheduleArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: npm run schedule-deleted-content-key -- [--run] [--show] [--remove] [--hour 9] [--minute 0]')
    return
  }
  if (options.remove) {
    await removeDailyTask(DELETED_CONTENT_KEY_TASK)
    console.log(`已删除计划任务 ${DELETED_CONTENT_KEY_TASK}`)
    return
  }
  if (options.show) {
    console.log(await showDailyTask(DELETED_CONTENT_KEY_TASK))
    return
  }
  if (options.run) {
    process.exitCode = await runPrune()
    return
  }
  await installTask(options.clock)
}
