import type { Dirent } from 'node:fs'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DETAIL_NAME } from '../posts/post-list-change.ts'

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function addDetailIds(dir: string, ids: Set<number>): Promise<void> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  }
  catch (error) {
    if (isMissing(error))
      return
    throw error
  }
  for (const name of names) {
    const match = DETAIL_NAME.exec(name)
    if (match)
      ids.add(Number(match[1]))
  }
}

async function addPostIds(file: string, host: string, ids: Set<number>, requireSite: boolean): Promise<void> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  }
  catch (error) {
    if (isMissing(error))
      return
    throw error
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim())
      continue
    try {
      const row = JSON.parse(line) as { site?: unknown; id?: unknown; sources?: Array<{ site?: unknown; id?: unknown }> }
      const candidates = [{ site: row.site, id: row.id }, ...(Array.isArray(row.sources) ? row.sources : [])]
      for (const candidate of candidates) {
        if (typeof candidate.id !== 'number' || !Number.isInteger(candidate.id) || candidate.id < 0)
          continue
        const site = typeof candidate.site === 'string' ? candidate.site.toLowerCase() : ''
        if (requireSite && site !== host)
          continue
        if (!requireSite && site && site !== host)
          continue
        ids.add(candidate.id)
      }
    }
    catch {
      // ignore a truncated trailing line
    }
  }
}

async function walk(dir: string, host: string, ids: Set<number>, depth: number): Promise<void> {
  if (depth > 4)
    return
  let entries: Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  }
  catch (error) {
    if (isMissing(error))
      return
    throw error
  }
  for (const entry of entries) {
    if (entry.isFile() && (entry.name === 'posts-merged.jsonl' || entry.name === 'posts.jsonl')) {
      await addPostIds(path.join(dir, entry.name), host, ids, true)
      continue
    }
    if (!entry.isDirectory() || entry.name.startsWith('.'))
      continue
    if (entry.name.toLowerCase() === host) {
      const base = path.join(dir, entry.name)
      await addDetailIds(path.join(base, 'api', 'posts'), ids)
      await addPostIds(path.join(base, 'posts.jsonl'), host, ids, false)
      continue
    }
    if (entry.name === 'media' || entry.name === 'api' || entry.name === 'node_modules')
      continue
    if (depth < 3)
      await walk(path.join(dir, entry.name), host, ids, depth + 1)
  }
}

export function archiveRootFor(outDir: string): string {
  const root = path.resolve(outDir)
  const nested = path.join(root, 'authenticated')
  try {
    const layout = readFileSync(path.join(root, '.archive-layout'), 'utf8').trim()
    if (layout === '.') return root
    if (layout === 'authenticated') return nested
    throw new Error('Invalid archive layout')
  }
  catch (error) {
    if (!isMissing(error)) throw error
  }
  if (existsSync(nested)) return nested
  if (path.basename(root) !== 'data' || existsSync(path.join(root, 'posts-merged.jsonl')) || existsSync(path.join(root, 'index.html')))
    return root
  if (existsSync(root) && readdirSync(root, { withFileTypes: true }).some(entry =>
    entry.isDirectory() && existsSync(path.join(root, entry.name, 'api', 'posts'))))
    return root
  return nested
}

// An explicit path to the active archive must use the same work lock and report directory.
export function crawlDestination(outDir: string, dataDir = 'data') {
  const base = path.resolve(outDir)
  const data = path.resolve(dataDir)
  if (!path.relative(data, base) || (!path.relative(data, path.dirname(base)) && !path.relative(archiveRootFor(data), base)))
    return { base: data, managed: true }
  return { base, managed: existsSync(path.join(base, '.archive-layout')) || existsSync(path.join(base, 'index.html')) }
}

export async function pinArchiveRoot(outDir: string): Promise<string> {
  const root = path.resolve(outDir)
  const marker = path.join(root, '.archive-layout')
  const selected = archiveRootFor(root)
  if (!existsSync(marker)) {
    await fs.mkdir(root, { recursive: true })
    const temporary = marker + '.' + randomUUID()
    try {
      await fs.writeFile(temporary, path.relative(root, selected) || '.', { flag: 'wx' })
      await fs.link(temporary, marker).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    }
    finally { await fs.rm(temporary, { force: true }) }
  }
  return archiveRootFor(root)
}

export function incrementalSiteDir(outDir: string, host: string, incremental: boolean): string {
  const root = path.resolve(outDir)
  if (!incremental)
    return path.join(root, host)
  return path.join(archiveRootFor(root), host)
}

export async function findLocalPostIds(root: string, host: string, archiveRoot?: string): Promise<Set<number>> {
  const ids = new Set<number>()
  if (archiveRoot) {
    for (const dir of new Set([path.resolve(root), archiveRoot])) {
      await addDetailIds(path.join(dir, host, 'api', 'posts'), ids)
      await addPostIds(path.join(dir, host, 'posts.jsonl'), host, ids, false)
      await addPostIds(path.join(dir, 'posts-merged.jsonl'), host, ids, true)
    }
  }
  else await walk(path.resolve(root), host.toLowerCase(), ids, 0)
  return ids
}

export async function writeIfAbsent(filePath: string, contents: string): Promise<boolean> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  let handle: fs.FileHandle
  try {
    handle = await fs.open(filePath, 'wx')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      return false
    throw error
  }
  try {
    await handle.writeFile(contents)
  }
  catch (error) {
    await handle.close()
    await fs.rm(filePath, { force: true })
    throw error
  }
  await handle.close()
  return true
}
