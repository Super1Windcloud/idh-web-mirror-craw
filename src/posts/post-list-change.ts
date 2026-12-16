import { createHash } from 'node:crypto'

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

/** post_<id>.json 或 post_<id>_<contentKey>.json。 */
export const DETAIL_NAME = /^post_(\d+)(?:_([0-9a-f]{16}))?\.json$/

export function isPostListFile(name: string): boolean {
  return /^(?:list_lastPostNew_p\d+|list_topic_\d+_p\d+|post_hotPost)\.json$/.test(name)
}

// Empty slots keep a fully scrubbed page from terminating cached pagination early.
export function scrubPostList(data: unknown, remove: (post: Record<string, unknown> & { id: number }) => boolean): unknown {
  const page = data as { result?: { data?: unknown[] }; hotPost?: unknown[] } | null
  const rows = page?.result?.data ?? page?.hotPost
  if (!page || !Array.isArray(rows)) return data
  let changed = false
  const cleaned = rows.map(row => {
    if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'number') return row
    if (!remove(row as Record<string, unknown> & { id: number })) return row
    changed = true
    return {}
  })
  if (!changed) return data
  return page.result?.data === rows
    ? { ...page, result: { ...page.result, data: cleaned } }
    : { ...page, hotPost: cleaned }
}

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

/** 聚合时除正文外仍精确比较的字段。media、video、avatar 是各站自己的资源路径，同一篇也会不同，不参与这道校验。 */
export const GROUP_MATCH_FIELDS = [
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

/** 这些字段按和内容版本相同的规则规范化后拼接。正文不在里面。 */
export function groupMatchSignature(row: object): string {
  const record = row as Record<string, unknown>
  return GROUP_MATCH_FIELDS.map(field => canonical(record, field)).join('\0')
}

/** 同一编号的不同内容版本。空字段按空值计入，所以列表行和详情要对齐这些字段后指纹才相同。 */
export function contentKey(row: object): string {
  const record = row as Record<string, unknown>
  const snapshot: Record<string, string> = {}
  for (const field of COMPARED_FIELDS)
    snapshot[field] = canonical(record, field)
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 16)
}

export interface DeletionRecord {
  id: number
  contentKey?: string
}

/**
 * 删除记录要同时对上编号和字段内容。
 * 没有 contentKey 的旧记录，只在还能对上已保存内容、或本地已经没有可对照的内容时命中。
 */
export function listedVersionDeleted(live: object, records: readonly DeletionRecord[], saved: readonly object[]): boolean {
  if (records.length === 0)
    return false
  const specific = records.filter(record => record.contentKey)
  if (specific.some(record => record.contentKey === contentKey(live)))
    return true
  for (const version of saved) {
    if (changedListFields(live, version).length > 0)
      continue
    if (specific.some(record => record.contentKey === contentKey(version)))
      return true
  }
  if (!records.some(record => !record.contentKey))
    return false
  if (saved.length === 0)
    return true
  return saved.some(version => changedListFields(live, version).length === 0)
}
