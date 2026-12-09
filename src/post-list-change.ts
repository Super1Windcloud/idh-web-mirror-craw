import fs from 'node:fs/promises'
import path from 'node:path'
import { deletedPostKey } from './deleted-posts.ts'

const REFRESH_POSTS_FILE = 'refresh-posts.jsonl'

const COMPARED_FIELDS = [
  'content',
  'media',
  'video',
  'avatar',
  'phone',
  'name',
  'age',
  'household',
  'service',
  'address',
  'title',
  'brief',
  'topicName',
  'status',
  'isPrivate',
  'postTop',
] as const

function text(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value))
    return String(value)
  if (typeof value !== 'string')
    return ''
  return value.normalize('NFC').replace(/\r\n?/g, '\n').trim()
}

function mediaList(value: unknown): string[] {
  if (!Array.isArray(value))
    return []
  return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean)
}

function topicName(row: Record<string, unknown>): string {
  const direct = text(row.topicName)
  if (direct)
    return direct
  const info = row.topicInfo
  if (!info || typeof info !== 'object')
    return ''
  return text((info as { topicName?: unknown }).topicName)
}

function canonical(row: Record<string, unknown>, field: typeof COMPARED_FIELDS[number]): string {
  if (field === 'topicName')
    return topicName(row)
  if (field === 'media' || field === 'video' || field === 'avatar')
    return JSON.stringify(mediaList(row[field]))
  return text(row[field])
}

export function savedPostResult(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object')
    return null
  const wrapper = parsed as { result?: unknown }
  const post = wrapper.result && typeof wrapper.result === 'object' ? wrapper.result : parsed
  if (!post || typeof post !== 'object' || typeof (post as { id?: unknown }).id !== 'number')
    return null
  return post as Record<string, unknown>
}

/** 只比较列表和详情都稳定携带的字段。阅读数、收藏态、置顶到期时间两边本来就会不同。 */
export function changedListFields(live: object, saved: object): string[] {
  const left = live as Record<string, unknown>
  const right = saved as Record<string, unknown>
  const changed: string[] = []
  for (const field of COMPARED_FIELDS) {
    const liveHasField = field === 'topicName'
      ? Object.prototype.hasOwnProperty.call(left, 'topicName') || Object.prototype.hasOwnProperty.call(left, 'topicInfo')
      : Object.prototype.hasOwnProperty.call(left, field)
    if (!liveHasField)
      continue
    if (canonical(left, field) !== canonical(right, field))
      changed.push(field)
  }
  return changed
}

export function refreshPostsPath(archiveRoot: string): string {
  return path.join(archiveRoot, REFRESH_POSTS_FILE)
}

export async function appendRefreshPost(archiveRoot: string, site: string, id: number): Promise<void> {
  const file = refreshPostsPath(archiveRoot)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.appendFile(file, `${JSON.stringify({ site: site.toLowerCase(), id })}\n`)
}

export async function readRefreshPostKeys(archiveRoot: string): Promise<Set<string>> {
  const keys = new Set<string>()
  let text = ''
  try {
    text = await fs.readFile(refreshPostsPath(archiveRoot), 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return keys
    throw error
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim())
      continue
    try {
      const row = JSON.parse(line) as { site?: unknown, id?: unknown }
      if (typeof row.site === 'string' && typeof row.id === 'number' && Number.isInteger(row.id) && row.id >= 0)
        keys.add(deletedPostKey(row.site, row.id))
    }
    catch {
      // 忽略写到一半的最后一行
    }
  }
  return keys
}

export async function removeRefreshPostKeys(archiveRoot: string, keys: ReadonlySet<string>): Promise<void> {
  if (keys.size === 0)
    return
  const file = refreshPostsPath(archiveRoot)
  let text = ''
  try {
    text = await fs.readFile(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return
    throw error
  }
  const kept = text.split(/\r?\n/).filter((line) => {
    if (!line.trim())
      return false
    try {
      const row = JSON.parse(line) as { site?: unknown, id?: unknown }
      if (typeof row.site !== 'string' || typeof row.id !== 'number')
        return true
      return !keys.has(deletedPostKey(row.site, row.id))
    }
    catch {
      return true
    }
  })
  if (kept.length === 0)
    await fs.rm(file, { force: true })
  else
    await fs.writeFile(file, `${kept.join('\n')}\n`)
}
