import type { Dirent } from 'node:fs'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DETAIL_NAME } from './post-list-change.ts'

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
    if (!entry.isDirectory())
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
  if (existsSync(path.join(nested, 'index.html')) || existsSync(path.join(nested, 'posts-merged.jsonl')))
    return nested
  return root
}

export function incrementalSiteDir(outDir: string, host: string, incremental: boolean): string {
  const root = path.resolve(outDir)
  if (!incremental)
    return path.join(root, host)
  return path.join(archiveRootFor(root), host)
}

export async function findLocalPostIds(root: string, host: string): Promise<Set<number>> {
  const ids = new Set<number>()
  await walk(path.resolve(root), host.toLowerCase(), ids, 0)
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
