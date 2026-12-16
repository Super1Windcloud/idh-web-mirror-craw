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

async function invalidCache(file: string, detail: RegExpExecArray | null): Promise<boolean> {
  const text = await fs.readFile(file, 'utf8')
  try {
    const data = JSON.parse(text)
    return detail ? !validDetail(data, Number(detail[1]), detail[2])
      : String(data?.code) !== '0' || !Array.isArray(data?.result?.data)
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
export async function installSiteFiles(from: string, to: string, mode: 'incremental' | 'archive', directory: 'site' | 'api' | 'details' | 'comments' | 'other' = 'site'): Promise<void> {
  await fs.mkdir(to, { recursive: true })
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const staged = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      const child = directory === 'site' && entry.name === 'api' ? 'api'
        : directory === 'api' && entry.name === 'posts' ? 'details'
        : directory === 'api' && entry.name === 'comments' ? 'comments' : 'other'
      await installSiteFiles(staged, target, mode, child)
      continue
    }
    if (!entry.isFile()) throw new Error('Unexpected staged entry: ' + entry.name)
    if (directory === 'site' && ['posts.jsonl', 'comments.jsonl', 'users.jsonl', 'failures.jsonl', 'media-manifest.jsonl'].includes(entry.name)) {
      const previous = await textOrEmpty(target)
      const seen = mode === 'incremental' ? new Set(previous.split(/\r?\n/)) : undefined
      const additions = (await fs.readFile(staged, 'utf8')).split(/\r?\n/).filter(line => line && !seen?.has(line))
      if (additions.length)
        await writeAtomic(target, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + additions.join('\n') + '\n')
      continue
    }
    if ((directory === 'site' && ['report.json', 'pending-comments.json'].includes(entry.name)) || (mode === 'archive' && directory === 'api')) {
      await writeAtomic(target, await fs.readFile(staged, 'utf8'))
      continue
    }
    const info = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (info && (info.size > 0 || (mode === 'archive' && directory === 'details'))) {
      const detail = directory === 'details' ? DETAIL_NAME.exec(entry.name) : null
      const comment = directory === 'comments' && /^post_\d+_p\d+\.json$/.test(entry.name)
      if (mode !== 'incremental' || (!detail && !comment) || !await invalidCache(target, detail)) continue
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
