import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../shared/atomic-file.ts'
import { contentKey, DETAIL_NAME, savedPostResult } from '../posts/post-list-change.ts'

export function validDetail(data: unknown, id: number, key?: string): boolean {
  const saved = savedPostResult(data)
  const code = (data as { code?: unknown } | null)?.code
  return (code === undefined || code === 0) && saved?.id === id && (!key || contentKey(saved) === key)
}

async function invalidCache(file: string, detail: RegExpExecArray): Promise<boolean> {
  const text = await fs.readFile(file, 'utf8')
  try {
    const data = JSON.parse(text)
    return !validDetail(data, Number(detail[1]), detail[2])
  }
  catch (error) {
    if (error instanceof SyntaxError) return true
    throw error
  }
}

export function crawlWorkDir(root: string): string {
  return path.join(path.dirname(root), '.' + path.basename(root) + '-crawl-work')
}

export async function textOrEmpty(file: string): Promise<string> {
  try { return await fs.readFile(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

// Existing immutable files win. JSONL deltas can be replayed after a partial installation.
export async function installSiteFiles(from: string, to: string, mode: 'incremental' | 'archive', directory: 'site' | 'api' | 'details' | 'other' = 'site'): Promise<void> {
  await fs.mkdir(to, { recursive: true })
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    // Do not restore legacy comment files when replaying a pre-upgrade run.
    if (directory === 'site' && ['comments.jsonl', 'pending-comments.json'].includes(entry.name)) continue
    if (directory === 'api' && entry.name === 'comments') continue
    const staged = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      const child = directory === 'site' && entry.name === 'api' ? 'api'
        : directory === 'api' && entry.name === 'posts' ? 'details' : 'other'
      await installSiteFiles(staged, target, mode, child)
      continue
    }
    if (!entry.isFile()) throw new Error('Unexpected staged entry: ' + entry.name)
    if (directory === 'site' && ['posts.jsonl', 'users.jsonl', 'failures.jsonl', 'media-manifest.jsonl'].includes(entry.name)) {
      const previous = await textOrEmpty(target)
      const seen = mode === 'incremental' ? new Set(previous.split(/\r?\n/)) : undefined
      const additions = (await fs.readFile(staged, 'utf8')).split(/\r?\n/).filter(line => line && !seen?.has(line))
      if (additions.length)
        await writeAtomic(target, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + additions.join('\n') + '\n')
      continue
    }
    if ((directory === 'site' && entry.name === 'report.json') || (mode === 'archive' && directory === 'api')) {
      await writeAtomic(target, await fs.readFile(staged, 'utf8'))
      continue
    }
    const info = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (info && (info.size > 0 || (mode === 'archive' && directory === 'details'))) {
      const detail = directory === 'details' ? DETAIL_NAME.exec(entry.name) : null
      if (mode !== 'incremental' || !detail || !await invalidCache(target, detail)) continue
      if (await invalidCache(staged, detail)) throw new Error('Invalid staged cache ' + entry.name)
    }
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      await fs.copyFile(staged, temp, fs.constants.COPYFILE_EXCL)
      await fs.rename(temp, target)
    }
    finally { await fs.rm(temp, { force: true }) }
  }
}
