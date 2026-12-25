import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { replaceAtomic, writeAtomic } from '../shared/atomic-file.ts'
import { contentKey, DETAIL_NAME, savedPostResult } from '../posts/post-list-change.ts'
import { isEmptyListPage } from './list-response.ts'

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
export async function installSiteFiles(from: string, to: string, mode: 'incremental' | 'full' | 'archive', directory: 'site' | 'api' | 'details' | 'other' = 'site', excluded = new Set<string>()): Promise<void> {
  // An interrupted older run can still contain downloads that are no longer collected.
  if (directory === 'site') {
    const manifest = await textOrEmpty(path.join(from, 'media-manifest.jsonl'))
    const images = new Set<string>()
    for (const line of manifest.split(/\r?\n/)) {
      if (!line.trim()) continue
      const row = JSON.parse(line)
      if (typeof row.path !== 'string') continue
      const relative = path.normalize(row.path)
      if (!relative.startsWith('media' + path.sep)) continue
      const file = path.join(from, relative)
      if (row.kind === 'image') images.add(file)
      else if (row.kind) excluded.add(file)
    }
    for (const image of images) excluded.delete(image)
  }
  await fs.mkdir(to, { recursive: true })
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    if (directory === 'site' && ['comments.jsonl', 'pending-comments.json', 'users.jsonl'].includes(entry.name)) continue
    if (directory === 'api' && (entry.name === 'comments' || /^video_list_o\d+_p\d+\.json$/.test(entry.name))) continue
    const staged = path.join(from, entry.name)
    if (excluded.has(staged)) continue
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      const child = directory === 'site' && entry.name === 'api' ? 'api'
        : directory === 'api' && entry.name === 'posts' ? 'details' : 'other'
      await installSiteFiles(staged, target, mode, child, excluded)
      continue
    }
    if (!entry.isFile()) throw new Error('Unexpected staged entry: ' + entry.name)
    if (directory === 'site' && ['posts.jsonl', 'failures.jsonl', 'media-manifest.jsonl'].includes(entry.name)) {
      const previous = await textOrEmpty(target)
      const seen = mode !== 'archive' ? new Set(previous.split(/\r?\n/)) : undefined
      const additions = (await fs.readFile(staged, 'utf8')).split(/\r?\n/).filter(line =>
        line.trim() && !seen?.has(line) && (entry.name !== 'media-manifest.jsonl' || JSON.parse(line).kind === 'image'))
      if (additions.length)
        await writeAtomic(target, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + additions.join('\n') + '\n')
      continue
    }
    if ((directory === 'site' && entry.name === 'report.json') || (mode !== 'incremental' && directory === 'api')) {
      const text = await fs.readFile(staged, 'utf8')
      if (directory === 'api' && isEmptyListPage(entry.name, JSON.parse(text)))
        await fs.rm(target, { force: true })
      else
        await writeAtomic(target, text)
      continue
    }
    const info = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (info && (info.size > 0 || (mode === 'archive' && directory === 'details'))) {
      const detail = directory === 'details' ? DETAIL_NAME.exec(entry.name) : null
      if (mode === 'archive' || !detail || !await invalidCache(target, detail)) continue
      if (await invalidCache(staged, detail)) throw new Error('Invalid staged cache ' + entry.name)
    }
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      await fs.copyFile(staged, temp, fs.constants.COPYFILE_EXCL)
      await replaceAtomic(temp, target)
    }
    finally { await fs.rm(temp, { force: true }) }
  }
}
