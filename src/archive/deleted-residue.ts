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
  images?: Array<{ path?: string | null, url?: string }>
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

async function mediaInventory(root: string, site: string) {
  const files = new Map<string, string>()
  async function visit(relative: string): Promise<void> {
    const dir = path.join(root, relative)
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      const file = path.join(relative, entry.name)
      if (entry.isSymbolicLink()) throw new Error('Linked media path: ' + file)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile()) files.set(fileKey(file), file)
    }
  }
  await visit(path.join(site, 'media'))
  return files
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
  sweep = false,
) {
  root = await fs.realpath(root)
  const totals = { listRows: 0, listFiles: 0, commentRows: 0, commentFiles: 0, detailFiles: 0, postRows: 0,
    manifestRows: 0, staleManifestRows: 0, orphanFiles: 0, mediaFiles: 0, videos: 0, mediaBytes: 0, sharedFiles: 0, retainedCommentFiles: 0, retainedCommentRows: 0 }
  const keep = new Set<string>()
  const candidates = new Map<string, string>()
  const writes = new Map<string, string>()
  const deletes: string[] = []
  const sites = new Map<string, Map<number, Set<string>>>()
  if (sweep) {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9.-]*$/i.test(entry.name)) continue
      const contents = await names(path.join(root, entry.name))
      if (contents.includes('api') || contents.includes('posts.jsonl') || contents.includes('media-manifest.jsonl'))
        sites.set(entry.name.toLowerCase(), new Map())
    }
  }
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
      else if (image.url) {
        for (const source of post.sources?.length ? post.sources : [post]) {
          const file = mediaPath(source.site, image.url)
          if (file) keep.add(fileKey(file))
        }
      }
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
    const inventory = sweep ? await mediaInventory(root, site) : undefined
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
      if (!remove) {
        remember((post.userInfo as Row | undefined)?.avatar, false)
        remember((post.topicInfo as Row | undefined)?.coverImage, false)
        remember((post.topicInfo as Row | undefined)?.bgImage, false)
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
        catch {
          if (sweep) throw new Error('Invalid JSONL during media scan: ' + file)
          return true
        }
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
      const relative = typeof row.path === 'string' ? path.normalize(row.path) : undefined
      if (relative && !relative.startsWith('media' + path.sep)) throw new Error('Invalid manifest path')
      const file = relative ? path.join(site, relative) : mediaPath(site, row.url)
      if (!file) throw new Error('Missing manifest path')
      const key = fileKey(file)
      if (inventory && !inventory.has(key)) {
        totals.staleManifestRows++
        return true
      }
      const deleted = byId.get(id)
      // Legacy rows have no fingerprint. A matching path from the removed
      // version is stronger evidence than a different live version of its ID.
      const remove = row.kind === 'comment-image'
        ? removedComments.has(String(row.sourceId))
        : isPost && !!deleted && (deleted.has('') || (typeof row.contentKey === 'string'
          ? deleted.has(row.contentKey) : !active.has(id) || candidates.has(key)))
      if (remove) candidates.set(key, file)
      else keep.add(key)
      return remove
    })
    if (inventory) {
      for (const [key, file] of inventory) {
        if (keep.has(key) || candidates.has(key) || !/\.(?:jpe?g(?:_public)?|png|gif|webp|avif)$/i.test(file)) continue
        candidates.set(key, file)
        totals.orphanFiles++
      }
    }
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
