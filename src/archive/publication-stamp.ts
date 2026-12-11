import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DETAIL_NAME } from '../posts/post-list-change.ts'
import { deletedPostFiles } from '../posts/deleted-posts.ts'

export async function fileStamp(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file, { bigint: true })
    return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '-'
    throw error
  }
}

export async function archiveInputRevision(outDir: string, root: string, tombstoneRoot = root): Promise<string> {
  const files = [path.join(root, 'posts-merged.jsonl'), ...deletedPostFiles(outDir, tombstoneRoot)]
  return JSON.stringify(await Promise.all(files.map(fileStamp)))
}

// Compare cheap metadata first. A missing or changed input triggers the canonical full rebuild.
export async function publicationStamp(outDir: string, root: string, sites: string[], missingMedia: string[]): Promise<string> {
  const hash = createHash('sha256')
  const files = new Set([...deletedPostFiles(outDir, root), path.join(root, 'index.html'), path.join(root, 'posts-merged.jsonl'), ...missingMedia])
  for (const site of sites) {
    hash.update(site + '\0')
    for (const base of new Set([path.resolve(outDir, site), path.join(root, site)])) {
      files.add(path.join(base, 'posts.jsonl'))
      const dir = path.join(base, 'api', 'posts')
      const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [] as string[]
        throw error
      })
      for (const name of names)
        if (DETAIL_NAME.test(name)) files.add(path.join(dir, name))
    }
  }
  const sorted = [...files].sort()
  for (let i = 0; i < sorted.length; i += 64) {
    const batch = sorted.slice(i, i + 64)
    const stats = await Promise.all(batch.map(fileStamp))
    for (const [index, file] of batch.entries()) hash.update(file + '\0' + stats[index] + '\0')
  }
  return hash.digest('hex')
}
