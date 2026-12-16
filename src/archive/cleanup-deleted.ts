import fs from 'node:fs/promises'
import path from 'node:path'
import { archiveRootFor } from '../incremental/incremental.ts'
import { crawlWorkDir } from '../crawler/staged-files.ts'
import { readDeletedPosts, type DeletedPost } from '../posts/deleted-posts.ts'
import { withArchiveLock } from './archive-lock.ts'
import { recoverArchiveDeletion, repairDeletedSourcesUnlocked } from './archive.ts'
import { cleanupResidue } from './deleted-residue.ts'

async function verifiedPosts(archive: string) {
  const merged = await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')
  const posts = merged.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
  const html = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
  const payload = /<script type="application\/json" id="post-data">([\s\S]*?)<\/script>/.exec(html)
  if (!payload || JSON.stringify(JSON.parse(payload[1])) !== JSON.stringify(posts))
    throw new Error('HTML 和归档索引不一致，已停止清理')
  return posts
}

// The caller holds both locks. Never sweep files from a partially installed run.
export async function cleanupArchiveUnlocked(archive: string, records: readonly DeletedPost[], apply: boolean, repairIndex = false) {
  const pending = path.join(crawlWorkDir(archive), 'ready.json')
  if (await fs.stat(pending).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })) throw new Error('存在尚未提交的增量抓取，已停止媒体清理')
  let posts = await verifiedPosts(archive)
  const targets = records.filter(record => record.contentKey)
  const repaired = apply && repairIndex ? await repairDeletedSourcesUnlocked(archive, targets) : 0
  if (repaired) posts = await verifiedPosts(archive)
  const result = await cleanupResidue(archive, targets, posts, apply, [], true)
  return { apply, repaired, records: records.length, skippedUnkeyed: records.length - targets.length, ...result }
}

export async function cleanupDeleted(root: string, apply: boolean) {
  const archive = path.resolve(root)
  return withArchiveLock(crawlWorkDir(archive), () => withArchiveLock(archive, async () => {
    if (apply) await recoverArchiveDeletion(archive)
    const records = await readDeletedPosts(archive, archive)
    return cleanupArchiveUnlocked(archive, records, apply)
  }))
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--apply')) throw new Error('Usage: npm run cleanup-deleted -- [--apply]')
  console.log(JSON.stringify(await cleanupDeleted(archiveRootFor('data'), args.includes('--apply')), null, 2))
}
