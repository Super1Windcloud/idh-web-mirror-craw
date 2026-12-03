import fs from 'node:fs/promises'
import path from 'node:path'

export const DELETED_POSTS_FILE = 'deleted-posts.jsonl'

export interface DeletedPost {
  site: string
  id: number
  deletedAt: string
}

export function deletedPostKey(site: string, id: number): string {
  return `${site.toLowerCase()}#${id}`
}

async function readDeletedFile(filePath: string): Promise<DeletedPost[]> {
  let text: string
  try {
    text = await fs.readFile(filePath, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return []
    throw error
  }
  const posts: DeletedPost[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim())
      continue
    try {
      const row = JSON.parse(line) as Partial<DeletedPost>
      const id = row.id
      if (typeof row.site !== 'string' || typeof id !== 'number' || !Number.isInteger(id) || id < 0)
        continue
      posts.push({
        site: row.site,
        id,
        deletedAt: typeof row.deletedAt === 'string' ? row.deletedAt : '',
      })
    }
    catch {
      // ignore a truncated trailing line
    }
  }
  return posts
}

export function deletedPostFiles(outDir: string): string[] {
  const root = path.resolve(outDir)
  return [
    path.join(root, DELETED_POSTS_FILE),
    path.join(root, 'authenticated', DELETED_POSTS_FILE),
  ]
}

export async function readDeletedPostKeys(outDir: string): Promise<Set<string>> {
  const keys = new Set<string>()
  for (const file of deletedPostFiles(outDir)) {
    for (const post of await readDeletedFile(file))
      keys.add(deletedPostKey(post.site, post.id))
  }
  return keys
}

export async function recordDeletedPosts(outDir: string, sources: Array<{ site: string; id: number }>): Promise<void> {
  if (sources.length === 0)
    return
  const file = path.join(path.resolve(outDir), DELETED_POSTS_FILE)
  const existing = new Set((await readDeletedFile(file)).map(post => deletedPostKey(post.site, post.id)))
  const deletedAt = new Date().toISOString()
  const lines: string[] = []
  for (const source of sources) {
    const key = deletedPostKey(source.site, source.id)
    if (existing.has(key))
      continue
    existing.add(key)
    lines.push(JSON.stringify({ site: source.site, id: source.id, deletedAt }))
  }
  if (lines.length === 0)
    return
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.appendFile(file, `${lines.join('\n')}\n`)
}
