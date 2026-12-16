import fs from 'node:fs/promises'
import path from 'node:path'
import { archiveRootFor } from '../incremental/incremental.ts'
import { crawlWorkDir } from '../crawler/staged-files.ts'
import { readDeletedPosts } from '../posts/deleted-posts.ts'
import { withArchiveLock } from './archive-lock.ts'
import { recoverArchiveDeletion } from './archive.ts'
import { cleanupResidue } from './deleted-residue.ts'

export async function cleanupDeleted(root: string, apply: boolean) {
  const archive = path.resolve(root)
  return withArchiveLock(crawlWorkDir(archive), () => withArchiveLock(archive, async () => {
    if (apply) await recoverArchiveDeletion(archive)
    const records = await readDeletedPosts(archive, archive)
    const merged = await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')
    const posts = merged.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
    const html = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
    const payload = /<script type="application\/json" id="post-data">([\s\S]*?)<\/script>/.exec(html)
    if (!payload || JSON.stringify(JSON.parse(payload[1])) !== JSON.stringify(posts))
      throw new Error('HTML 和归档索引不一致，已停止清理')
    const targets = records.filter(record => record.contentKey)
    const result = await cleanupResidue(archive, targets, posts, apply)
    return { apply, records: records.length, skippedUnkeyed: records.length - targets.length, ...result }
  }))
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--apply')) throw new Error('Usage: npm run cleanup-deleted -- [--apply]')
  console.log(JSON.stringify(await cleanupDeleted(archiveRootFor('data'), args.includes('--apply')), null, 2))
}
