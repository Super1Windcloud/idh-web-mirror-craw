import fs from 'node:fs/promises'
import path from 'node:path'
import { mediaRelativePath, normalizeMediaValue } from '../crawler/crawler.ts'
import { textOrEmpty } from '../crawler/staged-files.ts'
import { contentKey, DETAIL_NAME, isPostListFile, savedPostResult, scrubPostList } from '../posts/post-list-change.ts'
import { writeAtomic } from '../shared/atomic-file.ts'
import type { ArchiveSource } from './archive.ts'

type Row = Record<string, unknown>
type Post = Row & { id: number }
interface IndexRow extends ArchiveSource {
  sources?: ArchiveSource[]
  images?: Array<{ path?: string | null }>
}

async function names(dir: string): Promise<string[]> {
  return fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

function mediaPath(site: string, value: unknown): string | undefined {
  const raw = normalizeMediaValue(value)
  if (!raw) return
  try {
    const url = new URL(raw, 'https://' + site)
    if (/^https?:$/.test(url.protocol) && url.pathname !== '/')
      return path.join(site, 'media', mediaRelativePath(url, site))
  }
  catch { /* Invalid URLs were never downloaded. */ }
}

function fileKey(file: string): string {
  const normalized = path.normalize(file)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

// All paths originate in archive records. Reject redirects through junctions before changing files.
async function checkPath(root: string, relative: string): Promise<number | undefined> {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..'))
    throw new Error('Invalid cleanup path')
  const file = path.resolve(root, relative)
  try {
    if (fileKey(await fs.realpath(file)) !== fileKey(file)) throw new Error('Linked cleanup path: ' + relative)
    const stat = await fs.lstat(file)
    if (!stat.isFile()) throw new Error('Unexpected cleanup target: ' + relative)
    return stat.size
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

// The caller owns the archive lock. Media is removed before its evidence so retries can rescan.
export async function cleanupResidue(
  root: string,
  records: readonly ArchiveSource[],
  posts: readonly IndexRow[],
  apply: boolean,
  removedImages: readonly string[] = [],
) {
  root = await fs.realpath(root)
  const totals = { listRows: 0, listFiles: 0, commentRows: 0, commentFiles: 0, detailFiles: 0, postRows: 0,
    manifestRows: 0, mediaFiles: 0, videos: 0, mediaBytes: 0, sharedFiles: 0, retainedCommentFiles: 0, retainedCommentRows: 0 }
  const keep = new Set<string>()
  const candidates = new Map<string, string>()
  const writes = new Map<string, string>()
  const deletes: string[] = []
  const sites = new Map<string, Map<number, Set<string>>>()
  for (const { site, id, contentKey: key } of records) {
    if (!/^[a-z0-9.-]+$/i.test(site) || site === '.' || site === '..' || !Number.isSafeInteger(id) || id < 0)
      throw new Error('Invalid cleanup source')
    const host = site.toLowerCase()
    const byId = sites.get(host) ?? new Map<number, Set<string>>()
    const keys = byId.get(id) ?? new Set<string>()
    keys.add(key ?? '')
    byId.set(id, keys)
    sites.set(host, byId)
  }
  for (const post of posts) {
    for (const image of post.images ?? []) {
      if (image.path) keep.add(fileKey(image.path))
    }
  }
  for (const file of removedImages) {
    const [host, dir] = path.normalize(file).split(path.sep)
    if (!/^[a-z0-9.-]+$/i.test(host) || host === '.' || host === '..' || dir !== 'media')
      throw new Error('Invalid archive media path')
    // A merged card may reference an image from a different site.
    if (!sites.has(host.toLowerCase())) sites.set(host.toLowerCase(), new Map())
    candidates.set(fileKey(file), file)
  }

  for (const [site, byId] of sites) {
    const active = new Set<number>()
    for (const post of posts) {
      for (const source of post.sources?.length ? post.sources : [post]) {
        if (source.site.toLowerCase() !== site) continue
        active.add(source.id)
        if (byId.get(source.id)?.has(source.contentKey ?? ''))
          throw new Error('Deleted version still present in archive index')
      }
    }
    const remember = (value: unknown, remove: boolean) => {
      const file = mediaPath(site, value)
      if (!file) return
      if (remove) candidates.set(fileKey(file), file)
      else keep.add(fileKey(file))
    }
    function inspectPost(post: Post): boolean {
      const keys = byId.get(post.id)
      const remove = !!keys && (keys.has('') || keys.has(contentKey(post)))
      if (!remove) active.add(post.id)
      for (const field of ['media', 'video', 'avatar']) {
        const values = post[field]
        if (Array.isArray(values)) for (const value of values) remember(value, remove && field !== 'avatar')
      }
      return remove
    }
    const api = path.join(site, 'api')
    const details = path.join(api, 'posts')
    const detailNames = await names(path.join(root, details))
    for (let offset = 0; offset < detailNames.length; offset += 32) {
      await Promise.all(detailNames.slice(offset, offset + 32).map(async name => {
        const match = DETAIL_NAME.exec(name)
        if (!match) return
        const file = path.join(details, name)
        const post = savedPostResult(JSON.parse(await fs.readFile(path.join(root, file), 'utf8')))
        if (!post || post.id !== Number(match[1]) || (match[2] && contentKey(post) !== match[2]))
          throw new Error('Invalid stored detail: ' + file)
        if (inspectPost(post as Post)) {
          deletes.push(file)
          totals.detailFiles++
        }
      }))
    }

    async function filterRows(name: string, remove: (row: Row) => boolean): Promise<number> {
      const file = path.join(site, name)
      const lines = (await textOrEmpty(path.join(root, file))).split(/\r?\n/).filter(line => line.trim())
      const retained = lines.filter(line => {
        let row: Row
        try { row = JSON.parse(line) }
        catch { return true } // Preserve a truncated JSONL line during cleanup.
        return !row || !remove(row)
      })
      if (retained.length !== lines.length) writes.set(file, retained.length ? retained.join('\n') + '\n' : '')
      return lines.length - retained.length
    }
    totals.postRows += await filterRows('posts.jsonl', row => {
      const post = savedPostResult(row)
      return post ? inspectPost(post as Post) : false
    })
    for (const name of await names(path.join(root, api))) {
      if (!isPostListFile(name)) continue
      const file = path.join(api, name)
      const data = JSON.parse(await fs.readFile(path.join(root, file), 'utf8'))
      const clean = scrubPostList(data, post => {
        const remove = inspectPost(post)
        if (remove) totals.listRows++
        return remove
      })
      if (clean !== data) {
        writes.set(file, JSON.stringify(clean, null, 1) + '\n')
        totals.listFiles++
      }
    }

    const removedComments = new Set<string>()
    function inspectComment(comment: Row, remove: boolean) {
      if (remove && comment.id != null) removedComments.add(String(comment.id))
      remember(comment.img, remove)
      remember((comment.userInfo as Row | undefined)?.avatar, false)
      if (Array.isArray(comment.children)) {
        for (const child of comment.children) inspectComment(child, remove)
      }
    }
    totals.commentRows += await filterRows('comments.jsonl', comment => {
      const id = comment.postId == null ? NaN : Number(comment.postId)
      const remove = byId.has(id) && !active.has(id)
      if (byId.has(id) && !remove) totals.retainedCommentRows++
      inspectComment(comment, remove)
      return remove
    })
    const comments = path.join(api, 'comments')
    const pages = await names(path.join(root, comments))
    for (let offset = 0; offset < pages.length; offset += 32) {
      await Promise.all(pages.slice(offset, offset + 32).map(async name => {
        const match = /^post_(\d+)_p\d+\.json$/.exec(name)
        if (!match) return
        const id = Number(match[1])
        const file = path.join(comments, name)
        const page = JSON.parse(await fs.readFile(path.join(root, file), 'utf8'))
        const rows: Row[] = page.result?.data ?? []
        const remove = byId.has(id) && !active.has(id) && rows.every(row => row.postId == null || Number(row.postId) === id)
        for (const row of rows) inspectComment(row, remove)
        if (remove) {
          deletes.push(file)
          totals.commentFiles++
        }
        else if (byId.has(id)) totals.retainedCommentFiles++
      }))
    }
    await filterRows('users.jsonl', user => {
      remember(user.avatar, false)
      return false
    })
    totals.manifestRows += await filterRows('media-manifest.jsonl', row => {
      const id = Number(row.sourceId)
      const isPost = row.kind === 'image' || row.kind === 'video' || row.kind === undefined
      const remove = row.kind === 'comment-image'
        ? removedComments.has(String(row.sourceId))
        : isPost && byId.has(id) && !active.has(id)
      if (remove && row.kind !== undefined) remember(row.url, true)
      if (!remove) remember(row.url, false)
      return remove
    })
  }

  const media: string[] = []
  for (const [key, file] of candidates) {
    const bytes = await checkPath(root, file)
    if (bytes === undefined) continue
    if (keep.has(key)) {
      totals.sharedFiles++
      continue
    }
    totals.mediaFiles++
    if (/\.(mp4|mov|webm|m4v)$/i.test(file)) totals.videos++
    totals.mediaBytes += bytes
    media.push(file)
  }
  for (const file of [...writes.keys(), ...deletes]) await checkPath(root, file)
  if (apply) {
    for (const file of media) await fs.rm(path.join(root, file), { force: true })
    for (const [file, text] of writes) await writeAtomic(path.join(root, file), text)
    for (const file of deletes) await fs.rm(path.join(root, file), { force: true })
  }
  return totals
}
