import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const DELETED_POSTS_FILE = 'deleted-posts.jsonl'

export interface DeletedPost {
  site: string
  id: number
  deletedAt: string
  contentKey?: string
}

const CONTENT_KEY = /^[0-9a-f]{16}$/

export function deletedPostKey(site: string, id: number, contentKey?: string): string {
  const base = `${site.toLowerCase()}#${id}`
  return contentKey ? `${base}#${contentKey}` : base
}

export async function readDeletedPostFile(filePath: string, keyedLines?: string[]): Promise<DeletedPost[]> {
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
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim())
      continue
    try {
      const row = JSON.parse(line) as Partial<DeletedPost>
      const id = row.id
      if (typeof row.site !== 'string' || !/^[a-z0-9_-][a-z0-9._-]*$/i.test(row.site) || row.site.endsWith('.')
        || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0)
        throw new Error('site/id 无效')
      const contentKey = row.contentKey
      if (contentKey !== undefined && (typeof contentKey !== 'string' || !CONTENT_KEY.test(contentKey)))
        throw new Error('contentKey 无效')
      if (contentKey) keyedLines?.push(line)
      posts.push({
        site: row.site,
        id,
        deletedAt: typeof row.deletedAt === 'string' ? row.deletedAt : '',
        ...(contentKey ? { contentKey } : {}),
      })
    }
    catch (error) {
      const reason = error instanceof SyntaxError ? 'JSON 无效' : error instanceof Error ? error.message : '格式无效'
      throw new Error(`${filePath} 第 ${index + 1} 行删除记录异常，${reason}`)
    }
  }
  return posts
}

export function deletedPostFiles(outDir: string, archiveRoot?: string): string[] {
  const root = path.resolve(outDir)
  return [...new Set([root, archiveRoot ?? path.join(root, 'authenticated')])].map(dir => path.join(dir, DELETED_POSTS_FILE))
}

export async function readDeletedPosts(outDir: string, archiveRoot?: string): Promise<DeletedPost[]> {
  const posts: DeletedPost[] = []
  for (const file of deletedPostFiles(outDir, archiveRoot))
    posts.push(...await readDeletedPostFile(file))
  return posts
}

export async function readDeletedPostKeys(outDir: string, archiveRoot?: string): Promise<Set<string>> {
  const keys = new Set<string>()
  for (const post of await readDeletedPosts(outDir, archiveRoot))
    keys.add(deletedPostKey(post.site, post.id, post.contentKey))
  return keys
}

export async function recordDeletedPosts(outDir: string, sources: Array<{ site: string; id: number; contentKey?: string }>): Promise<void> {
  if (sources.length === 0)
    return
  const file = path.join(path.resolve(outDir), DELETED_POSTS_FILE)
  const existing = new Set((await readDeletedPostFile(file)).map(post => deletedPostKey(post.site, post.id, post.contentKey)))
  const deletedAt = new Date().toISOString()
  const lines: string[] = []
  for (const source of sources) {
    const contentKey = source.contentKey && CONTENT_KEY.test(source.contentKey) ? source.contentKey : undefined
    const key = deletedPostKey(source.site, source.id, contentKey)
    if (existing.has(key))
      continue
    existing.add(key)
    lines.push(JSON.stringify({ site: source.site, id: source.id, ...(contentKey ? { contentKey } : {}), deletedAt }))
  }
  if (lines.length === 0)
    return
  await fs.mkdir(path.dirname(file), { recursive: true })
  const previous = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return ''
    throw error
  })
  const separator = previous && !previous.endsWith('\n') ? '\n' : ''
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, `${previous}${separator}${lines.join('\n')}\n`, { flag: 'wx' })
    await fs.rename(temporary, file)
  }
  finally {
    await fs.rm(temporary, { force: true })
  }
}
