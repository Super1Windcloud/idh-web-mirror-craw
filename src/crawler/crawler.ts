import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { readDeletedPosts, type DeletedPost } from '../posts/deleted-posts.ts'
import { findLocalPostIds, incrementalSiteDir, writeIfAbsent } from '../incremental/incremental.ts'
import type { LastPostNewItem, LastPostNewResponse } from '../posts/last-post-new.ts'
import { changedListFields, contentKey, DETAIL_NAME, isPostListFile, listedVersionDeleted, savedPostResult, scrubPostList } from '../posts/post-list-change.ts'
import type { PostDetail, PostDetailResponse, PostDetailUser } from '../posts/post-detail.ts'
import { FirecrawlAccountError, FirecrawlCrawler } from './firecrawl-crawler.ts'
import { NativeCrawler, type RequestOptions, SiteAuthError } from './native-crawler.ts'
import { validDetail } from './staged-files.ts'
import { writeAtomic } from '../shared/atomic-file.ts'

export interface CrawlOptions extends RequestOptions {
  outDir: string
  archiveRoot?: string
  stageDir?: string
  parallelSites?: boolean
  adaptiveTopicPages?: boolean
  refresh: boolean
  downloadMedia: boolean
  includeVideo: boolean
  maxPosts: number
  maxCommentPages: number
  maxListPages: number
  incremental: boolean
  firecrawlApiKey?: string
  siteAuthTokens?: ReadonlyMap<string, string | undefined>
  log: (msg: string) => void
}

type CrawlPhase = 'localRead' | 'discovery' | 'postSelection' | 'detailsAndComments' | 'media' | 'localWrite'

interface TopicScanBaseline {
  fullAt: string
  pagination: string
}

interface TopicScanReport {
  topicId: number
  mode: 'full' | 'prefix' | 'incomplete'
  pages: number
  topicOnlyIds: number
  baseline?: TopicScanBaseline
}

const TOPIC_PREFIX_PAGES = 3
const TOPIC_FULL_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000

export interface SiteReport {
  site: string
  startedAt: string
  finishedAt: string
  topics: number
  postIds: number
  posts: number
  postsFailed: number
  fetchedThisRun: number
  newVersions: number
  comments: number
  users: number
  topicPagination?: TopicScanReport[]
  performance?: {
    phaseWallMs: Record<CrawlPhase, number>
    requests: ReturnType<NativeCrawler['requestMetrics']>
  }
  media: {
    discovered: number
    downloaded: number
    skipped: number
    failed: number
    bytes: number
  }
  failures: Array<{ kind: string; id: string | number; message: string }>
}

export const DEFAULT_OPTIONS: Omit<CrawlOptions, 'outDir' | 'log'> = {
  concurrency: 2,
  minIntervalMs: 350,
  timeoutMs: 30_000,
  retries: 4,
  refresh: false,
  downloadMedia: true,
  includeVideo: true,
  maxPosts: 0,
  maxCommentPages: 200,
  maxListPages: 4000,
  incremental: false,
}

export function mediaRelativePath(url: URL, host: string): string {
  const pathname = url.pathname.replace(/^\/+/, '')
  const relative = url.origin === `https://${host}`
    ? pathname
    : path.join('external', sanitizeSegment(url.host), pathname)
  return relative.split('/').map(sanitizeSegment).join('/')
}

function sanitizeSegment(segment: string): string {
  if (segment === '.' || segment === '..')
    return '_'
  return segment.replace(/[^a-zA-Z0-9._-]/g, '_')
}

/**
 * Some posts store their media list double-encoded, e.g.
 * `["/api/resource/image/a.jpg"` / `"/api/resource/image/b.jpg"]`.
 * Strip the stray JSON punctuation before building a URL.
 */
export function normalizeMediaValue(value: unknown): string | null {
  if (typeof value !== 'string')
    return null
  let result = value.trim()
  if (result.startsWith('['))
    result = result.slice(1)
  if (result.endsWith(']'))
    result = result.slice(0, -1)
  result = result.trim()
  if (result.startsWith('"'))
    result = result.slice(1)
  if (result.endsWith('"'))
    result = result.slice(0, -1)
  result = result.replace(/\\\//g, '/').trim()
  if (!result || result === ']' || result === '[')
    return null
  return result
}

interface ApiResponse<T> {
  code: number
  msg?: string
  result?: T
}

interface Paged<T> {
  data: T[]
  total?: number
  last_page?: number
  per_page?: number
  current_page?: number
}

function validPagedResponse<T>(response: ApiResponse<Paged<T>>): boolean {
  return String(response?.code) === '0' && Array.isArray(response.result?.data)
}

function topicPaginationKey(page: Paged<unknown>): string | undefined {
  const indicators = [page.last_page, page.per_page, page.total]
  if (indicators.every(value => Number.isSafeInteger(value) && value! >= 0) && page.per_page! > 0)
    return indicators.join(':')
}

interface CommentRecord {
  id: string | number
  postId?: string | number
  uid?: string | number
  content?: string
  img?: string
  userInfo?: { uid?: number; username?: string; avatar?: string; intro?: string; vip?: number; level?: number; gender?: number }
  [key: string]: unknown
}

interface TopicRecord {
  id: number
  topicName?: string
  coverImage?: string
  bgImage?: string
  [key: string]: unknown
}

interface MediaItem {
  url: string
  filePath: string
  kind: string
  sourceId: string | number
}

export interface PostImageRecord {
  site: string
  id: number
  createTime: string
  title: string
  content: string
  images: Array<{ url: string; path: string | null }>
  tags?: string[]
  contentKey?: string
}

export function postTags(post: { name?: unknown; age?: unknown; household?: unknown; service?: unknown; phone?: unknown }): string[] {
  const text = (value: unknown) => {
    if (typeof value === 'number' && Number.isFinite(value))
      return String(value)
    return typeof value === 'string' ? value.trim() : ''
  }
  const name = text(post.name)
  const age = text(post.age)
  const household = text(post.household)
  const service = text(post.service)
  const phone = text(post.phone)
  const tags: string[] = []
  if (name)
    tags.push(name)
  if (age)
    tags.push(`${age}歲`)
  if (household)
    tags.push(`家用 ${household}`)
  if (service)
    tags.push(`服務 ${service}`)
  if (phone)
    tags.push(`聯繫 ${phone}`)
  return tags
}

class JsonlFile {
  private readonly filePath: string
  private chain: Promise<void> = Promise.resolve()

  constructor(filePath: string) {
    this.filePath = filePath
  }

  append(record: unknown): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    this.chain = this.chain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true })
      await fs.appendFile(this.filePath, line)
    })
    return this.chain
  }

  flush(): Promise<void> {
    return this.chain
  }
}

async function readJsonl<T>(filePath: string): Promise<T[]> {
  try {
    const text = await fs.readFile(filePath, 'utf8')
    const out: T[] = []
    for (const line of text.split('\n')) {
      if (!line.trim())
        continue
      try {
        out.push(JSON.parse(line) as T)
      }
      catch {
        // ignore corrupted trailing line
      }
    }
    return out
  }
  catch {
    return []
  }
}

export class SiteCrawler {
  private static readonly pageErrorLimit = 5
  readonly host: string
  readonly baseDir: string
  private readonly apiDir: string
  private readonly mediaDir: string
  private readonly opts: CrawlOptions
  private readonly http: NativeCrawler
  private readonly log: (msg: string) => void
  private readonly postsFile: JsonlFile
  private readonly commentsFile: JsonlFile
  private readonly usersFile: JsonlFile
  private readonly mediaFile: JsonlFile
  private readonly failuresFile: JsonlFile

  private readonly postIds = new Set<number>()
  private readonly postIdsDone = new Set<number>()
  private readonly deletedIds = new Set<number>()
  private deletedRecords: DeletedPost[] = []
  private readonly localPostIds = new Set<number>()
  private readonly listedPosts = new Map<number, LastPostNewItem>()
  private detailVersions = new Map<number, Record<string, unknown>[]>()
  private readonly invalidOriginals = new Set<number>()
  private readonly pendingComments = new Map<number, string>()
  private readonly recoveredPosts = new Map<number, Record<string, unknown>[]>()
  private readonly commentIdsDone = new Set<string>()
  private readonly users = new Map<number, Record<string, unknown>>()
  private readonly mediaTasks: MediaItem[] = []
  private readonly mediaSeen = new Map<string, MediaItem>()
  private readonly failures: SiteReport['failures'] = []
  private topics: TopicRecord[] = []
  private topicHotCache: ApiResponse<TopicRecord[]> | null = null
  private topicClassCache: ApiResponse<Array<{ cateId: number; cateName: string }>> | null = null

  private stats = {
    posts: 0,
    postsFailed: 0,
    newVersions: 0,
    comments: 0,
    mediaDiscovered: 0,
    mediaDownloaded: 0,
    mediaSkipped: 0,
    mediaFailed: 0,
    mediaBytes: 0,
  }

  constructor(host: string, opts: CrawlOptions) {
    this.host = host
    this.opts = opts
    this.log = opts.log
    this.baseDir = opts.archiveRoot ? path.join(opts.archiveRoot, host) : incrementalSiteDir(opts.outDir, host, opts.incremental)
    this.apiDir = path.join(this.baseDir, 'api')
    this.mediaDir = path.join(this.baseDir, 'media')
    const origin = `https://${host}`
    this.http = opts.firecrawlApiKey
      ? new FirecrawlCrawler(origin, opts, opts.firecrawlApiKey)
      : new NativeCrawler(origin, opts, opts.siteAuthTokens?.get(host.toLowerCase()))
    const output = this.outputPath(this.baseDir)
    this.postsFile = new JsonlFile(path.join(output, 'posts.jsonl'))
    this.commentsFile = new JsonlFile(path.join(output, 'comments.jsonl'))
    this.usersFile = new JsonlFile(path.join(output, 'users.jsonl'))
    this.mediaFile = new JsonlFile(path.join(output, 'media-manifest.jsonl'))
    this.failuresFile = new JsonlFile(path.join(output, 'failures.jsonl'))
  }

  private outputPath(file: string): string {
    return this.opts.stageDir ? path.join(this.opts.stageDir, this.host, path.relative(this.baseDir, file)) : file
  }

  private get adaptiveTopicPages(): boolean {
    return Boolean(this.opts.adaptiveTopicPages && this.opts.incremental && this.opts.stageDir && this.opts.maxPosts === 0)
  }

  async run(): Promise<SiteReport> {
    const startedAt = new Date().toISOString()
    let phaseStartedAt = performance.now()
    const endPhase = () => {
      const now = performance.now()
      const elapsed = Math.round(now - phaseStartedAt)
      phaseStartedAt = now
      return elapsed
    }
    this.log(`[${this.host}] start -> ${this.baseDir}`)
    await fs.mkdir(this.outputPath(this.apiDir), { recursive: true })
    await this.loadDeletedIds()
    await this.loadLocalPostIds()
    await this.loadState()
    const localRead = endPhase()

    await this.fetchStaticInfo()
    const topicDirectoryComplete = await this.fetchTopics(!this.opts.incremental)
    const topicPagination = await this.enumeratePostIds(topicDirectoryComplete)
    if (!this.opts.incremental)
      await this.crawlVideoList()
    const discovery = endPhase()

    const ids: number[] = []
    const newVersionIds = new Set<number>()
    let skippedDeleted = 0
    let skippedLocal = 0
    if (this.opts.incremental)
      await this.loadDetailVersions()
    for (const id of this.postIds) {
      if (!this.opts.incremental) {
        if (this.deletedIds.has(id)) {
          skippedDeleted++
          continue
        }
        if (this.localPostIds.has(id) || this.postIdsDone.has(id)) {
          skippedLocal++
          continue
        }
        ids.push(id)
        continue
      }
      const decision = this.classifyListed(id)
      if (decision === 'deleted') {
        skippedDeleted++
        this.log(`[${this.host}] 帖子 ${id} 在本地删除记录中，已跳过`)
        continue
      }
      if (decision === 'unchanged') {
        skippedLocal++
        continue
      }
      if (decision === 'new-version') {
        newVersionIds.add(id)
        const fields = this.changedFields(id)
        this.log(`[${this.host}] 帖子 ${id} 内容已变化（${fields.join('、')}），作为新帖归档`)
        ids.push(id)
        continue
      }
      ids.push(id)
    }
    const limited = this.opts.maxPosts > 0 ? ids.slice(0, this.opts.maxPosts) : ids
    this.log(`[${this.host}] posts to fetch: ${limited.length} (already done: ${this.postIdsDone.size}, unchanged: ${skippedLocal}, changed: ${newVersionIds.size}, deleted: ${skippedDeleted})`)
    const postSelection = endPhase()

    const pendingFile = path.join(this.baseDir, 'pending-comments.json')
    const pending = this.opts.incremental ? await this.readCache<[number, string][]>(pendingFile) ?? [] : []
    for (const [id, key] of pending) {
      if (!Number.isSafeInteger(id) || id < 0 || typeof key !== 'string' || !/^[a-f0-9]{16}$/.test(key))
        throw new Error('Invalid pending comment record')
      this.pendingComments.set(id, key)
    }
    try {
      for (const [id, key] of pending)
        await this.resumeComments(id, key)
      await this.mapLimit(limited, this.opts.concurrency, async (id) => {
        await this.crawlPost(id, newVersionIds.has(id))
      })
    }
    finally {
      if (this.opts.incremental && (pending.length || this.pendingComments.size))
        await writeAtomic(this.outputPath(pendingFile), JSON.stringify([...this.pendingComments]))
    }
    const detailsAndComments = endPhase()

    if (this.opts.downloadMedia)
      await this.downloadMedia()
    const media = endPhase()

    await this.postsFile.flush()
    await this.commentsFile.flush()
    await this.usersFile.flush()
    await this.mediaFile.flush()
    await this.failuresFile.flush()
    await this.writeUsers()
    const localWrite = endPhase()

    const report: SiteReport = {
      site: this.host,
      startedAt,
      finishedAt: new Date().toISOString(),
      topics: this.topics.length,
      postIds: this.postIds.size,
      posts: this.postIdsDone.size,
      postsFailed: this.stats.postsFailed,
      fetchedThisRun: this.stats.posts,
      newVersions: this.stats.newVersions,
      comments: this.commentIdsDone.size,
      users: this.users.size,
      topicPagination,
      performance: {
        phaseWallMs: { localRead, discovery, postSelection, detailsAndComments, media, localWrite },
        requests: this.http.requestMetrics(),
      },
      media: {
        discovered: this.stats.mediaDiscovered,
        downloaded: this.stats.mediaDownloaded,
        skipped: this.stats.mediaSkipped,
        failed: this.stats.mediaFailed,
        bytes: this.stats.mediaBytes,
      },
      failures: this.failures,
    }
    const reportPath = this.outputPath(path.join(this.baseDir, 'report.json'))
    const reportBody = `${JSON.stringify(report, null, 2)}\n`
    if (this.opts.incremental)
      await writeIfAbsent(reportPath, reportBody)
    else
      await fs.writeFile(reportPath, reportBody)
    this.log(`[${this.host}] done: posts=${report.posts} comments=${report.comments} users=${report.users} media=${report.media.downloaded}/${report.media.discovered}`)
    return report
  }

  async runPostImages(): Promise<PostImageRecord[]> {
    try {
      return await this.collectPostImages()
    }
    finally {
      const writes = await Promise.allSettled([this.mediaFile.flush(), this.failuresFile.flush()])
      for (const result of writes) {
        if (result.status === 'rejected') throw result.reason
      }
    }
  }

  private async collectPostImages(): Promise<PostImageRecord[]> {
    this.log(`[${this.host}] discovering public posts`)
    await fs.mkdir(this.outputPath(this.apiDir), { recursive: true })
    await this.loadDeletedIds()
    await this.fetchStaticInfo(true)
    await this.fetchTopics(false)
    await this.enumeratePostIds()
    if (this.failures.length)
      throw new Error(`[${this.host}] post discovery incomplete: ${this.failures[0].message}`)

    const detailDir = path.join(this.apiDir, 'posts')
    const versions = await this.readImageVersions(detailDir)
    const stagedDetails = this.outputPath(detailDir)
    if (stagedDetails !== detailDir) {
      for (const [id, staged] of await this.readImageVersions(stagedDetails)) {
        const existing = versions.get(id) ?? []
        versions.set(id, [...existing, ...staged.filter(version => !existing.some(saved => saved.key === version.key))])
      }
    }
    const previous = await readJsonl<PostDetail>(path.join(this.baseDir, 'posts.jsonl'))
    for (const row of previous) {
      if (typeof row.id !== 'number' || versions.has(row.id))
        continue
      const saved = savedPostResult(row)
      if (!saved)
        continue
      versions.set(row.id, [{ post: saved, key: contentKey(saved) }])
    }
    const unkeyed = new Set<number>()
    const keyed = new Set<string>()
    for (const record of this.deletedRecords) {
      if (record.contentKey)
        keyed.add(`${record.id}#${record.contentKey}`)
      else
        unkeyed.add(record.id)
    }

    const posts: PostImageRecord[] = []
    const covered = new Set<number>()
    for (const [id, list] of versions) {
      covered.add(id)
      if (unkeyed.has(id))
        continue
      for (const version of list) {
        if (keyed.has(`${id}#${version.key}`))
          continue
        const record = this.toPostImage(version.post, version.key)
        if (record)
          posts.push(record)
      }
    }
    const missing = [...this.postIds].filter(id => !covered.has(id) && !unkeyed.has(id))
    const limit = this.opts.maxPosts > 0 ? Math.min(this.opts.maxPosts, missing.length) : missing.length
    await this.mapLimit(missing.slice(0, limit), this.opts.concurrency, async (id) => {
      let response: PostDetailResponse
      try {
        response = await this.http.getJson<PostDetailResponse>('post/detail', { id })
      }
      catch (error) {
        this.stats.postsFailed++
        this.recordFailure('post', id, error)
        return
      }
      if (response.code !== 0 || response.result?.id !== id) {
        this.stats.postsFailed++
        this.recordFailure('post', id, new Error(`code=${response.code} ${response.msg ?? ''}`))
        return
      }
      const saved = response.result
      if (!this.publicDetail(saved))
        return
      const key = contentKey(saved)
      if (keyed.has(`${id}#${key}`))
        return
      await writeIfAbsent(this.outputPath(path.join(detailDir, `post_${id}.json`)), `${JSON.stringify(response, null, 1)}\n`)
      const record = this.toPostImage(saved, key)
      if (record)
        posts.push(record)
    })

    if (this.opts.downloadMedia)
      await this.downloadMedia(true)

    const local = new Set<string>()
    await this.mapLimit(this.mediaTasks, this.opts.concurrency, async ({ filePath }) => {
      const stat = await this.mediaFileStat(filePath)
      if (stat?.isFile() && stat.size > 0)
        local.add(path.relative(this.opts.outDir, filePath))
    })
    for (const post of posts) {
      for (const image of post.images) {
        if (image.path && !local.has(image.path))
          image.path = null
      }
    }
    this.log(`[${this.host}] posts=${posts.length} listed=${this.postIds.size} deleted=${unkeyed.size} post-errors=${this.stats.postsFailed} `
      + `images=${local.size}/${this.mediaTasks.length} downloaded=${this.stats.mediaDownloaded} failures=${this.failures.length}`)
    return posts
  }

  private publicDetail(post: { status?: unknown, isPrivate?: unknown }): boolean {
    return (post.status == null || String(post.status) === '0')
      && (post.isPrivate == null || String(post.isPrivate) === '0')
  }

  private toPostImage(post: object, key: string): PostImageRecord | null {
    const row = post as Record<string, unknown>
    if (typeof row.id !== 'number' || !this.publicDetail(row))
      return null
    const images = new Map<string, PostImageRecord['images'][number]>()
    for (const value of Array.isArray(row.media) ? row.media : []) {
      const normalized = normalizeMediaValue(value)
      const task = normalized ? this.enqueueMedia(normalized, 'image', row.id) : undefined
      if (task)
        images.set(task.url, { url: task.url, path: path.relative(this.opts.outDir, task.filePath) })
    }
    const title = typeof row.title === 'string' ? row.title : ''
    const content = typeof row.content === 'string' ? row.content : ''
    if (!title && !content && images.size === 0)
      return null
    return {
      site: this.host,
      id: row.id,
      createTime: typeof row.createTime === 'string' ? row.createTime : '',
      title,
      content,
      images: [...images.values()],
      tags: postTags(row),
      contentKey: key,
    }
  }

  private async readImageVersions(detailDir: string): Promise<Map<number, Array<{ post: Record<string, unknown>, key: string }>>> {
    const versions = new Map<number, Array<{ post: Record<string, unknown>, key: string }>>()
    let names: string[] = []
    try {
      names = await fs.readdir(detailDir)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
      return versions
    }
    for (const name of names) {
      const match = DETAIL_NAME.exec(name)
      if (!match)
        continue
      let saved: Record<string, unknown> | null
      try {
        saved = savedPostResult(JSON.parse(await fs.readFile(path.join(detailDir, name), 'utf8')))
      }
      catch {
        continue
      }
      const id = Number(match[1])
      if (!saved || saved.id !== id)
        continue
      const key = contentKey(saved)
      if (match[2] && match[2] !== key)
        continue
      const list = versions.get(id) ?? []
      if (list.some(version => version.key === key))
        continue
      list.push({ post: saved, key })
      versions.set(id, list)
    }
    return versions
  }

  private async loadState(): Promise<void> {
    const posts = await readJsonl<PostDetail>(path.join(this.baseDir, 'posts.jsonl'))
    for (const post of posts) {
      if (typeof post.id !== 'number')
        continue
      this.rememberRecovered(post)
      if (this.deletedIds.has(post.id))
        continue
      this.postIdsDone.add(post.id)
      this.enqueuePostMedia(post)
    }
    const comments = await readJsonl<CommentRecord>(path.join(this.baseDir, 'comments.jsonl'))
    for (const comment of comments) {
      const postId = Number(comment.postId)
      if (Number.isInteger(postId) && this.deletedIds.has(postId))
        continue
      this.commentIdsDone.add(String(comment.id))
      this.enqueueCommentMedia(comment)
    }
    const users = await readJsonl<Record<string, unknown>>(path.join(this.baseDir, 'users.jsonl'))
    for (const user of users) {
      const uid = Number(user.uid)
      if (Number.isFinite(uid))
        this.users.set(uid, user)
    }
    if (posts.length || comments.length)
      this.log(`[${this.host}] resume: ${posts.length} posts, ${comments.length} comments, ${users.length} users on disk`)
  }

  private async readCache<T>(filePath: string): Promise<T | undefined> {
    let text: string
    try {
      text = await fs.readFile(filePath, 'utf8')
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return undefined
      throw error
    }
    try {
      return JSON.parse(text) as T
    }
    catch (error) {
      if (this.opts.incremental)
        throw new Error(`Refusing to overwrite unreadable cache ${filePath}`, { cause: error })
      return undefined
    }
  }

  private async cachedJson<T>(filePath: string, loader: () => Promise<T>, refresh = this.opts.refresh, discover = false, valid?: (data: T) => boolean): Promise<T> {
    if (refresh && this.opts.incremental)
      throw new Error('incremental crawl cannot refresh existing files')
    const output = this.outputPath(filePath)
    if (!(discover && this.opts.incremental) && !refresh) {
      let cached = !this.opts.incremental && output !== filePath ? await this.readCache<T>(output) : undefined
      if (cached === undefined) {
        try { cached = await this.readCache<T>(filePath) }
        catch (error) {
          if (!valid || !this.opts.stageDir || !(error instanceof Error && error.cause instanceof SyntaxError)) throw error
        }
      }
      if (cached !== undefined && (!valid || valid(cached)))
        return cached
    }
    const data = await loader()
    if (valid && !valid(data))
      throw new Error(`Invalid API response for ${path.basename(filePath)}`)
    if (this.opts.incremental) {
      if (!discover)
        await writeIfAbsent(output, `${JSON.stringify(data, null, 1)}\n`)
      return data
    }
    // Keep page lengths intact for cached pagination, while omitting deleted content on disk.
    const cached = this.deletedIds.size && isPostListFile(path.basename(filePath))
      ? scrubPostList(data, post => this.deletionRecords(post.id).some(record => record.contentKey === contentKey(post)))
      : data
    await fs.mkdir(path.dirname(output), { recursive: true })
    await fs.writeFile(output, `${JSON.stringify(cached, null, 1)}\n`)
    return data
  }

  private async fetchStaticInfo(topicsOnly = false): Promise<void> {
    const jobs: Array<[string, () => Promise<unknown>]> = [
      ['system_basic.json', () => this.http.getJson('system/basic')],
      ['system_config.json', () => this.http.getJson('system/config')],
      ['topic_notice.json', () => this.http.getJson('topic/notice')],
      ['topic_classList.json', () => this.http.getJson('topic/classList')],
      ['topic_hot.json', () => this.http.getJson('topic/hot')],
      ['link_list.json', () => this.http.postJson('link/list', { cateId: 0 })],
    ]
    for (const [file, load] of jobs) {
      if (topicsOnly && file !== 'topic_classList.json' && file !== 'topic_hot.json')
        continue
      if (this.opts.incremental && file !== 'topic_classList.json' && file !== 'topic_hot.json')
        continue
      try {
        const discover = this.opts.incremental && (file === 'topic_classList.json' || file === 'topic_hot.json')
        const valid = this.adaptiveTopicPages && discover ? (data: unknown) => {
          const response = data as ApiResponse<unknown>
          return String(response?.code) === '0' && Array.isArray(response.result)
        } : undefined
        const data = await this.cachedJson(path.join(this.apiDir, file), load, this.opts.refresh, discover, valid)
        if (file === 'topic_hot.json')
          this.topicHotCache = data as ApiResponse<TopicRecord[]>
        if (file === 'topic_classList.json')
          this.topicClassCache = data as ApiResponse<Array<{ cateId: number; cateName: string }>>
      }
      catch (error) {
        this.recordFailure('static', file, error)
      }
    }
  }

  private async fetchTopics(includeDetails = true): Promise<boolean> {
    const hot = this.topicHotCache ?? await this.safeJson<ApiResponse<TopicRecord[]>>(path.join(this.apiDir, 'topic_hot.json'))
    const classList = this.topicClassCache ?? await this.safeJson<ApiResponse<Array<{ cateId: number; cateName: string }>>>(path.join(this.apiDir, 'topic_classList.json'))
    const byId = new Map<number, TopicRecord>()
    let complete = true
    for (const topic of hot?.result ?? []) {
      if (typeof topic.id === 'number')
        byId.set(topic.id, topic)
    }
    for (const cate of classList?.result ?? []) {
      let empty = 0
      let errors = 0
      for (let page = 1; page <= this.opts.maxListPages; page++) {
        try {
          const res = await this.cachedJson<ApiResponse<Paged<TopicRecord>>>(path.join(this.apiDir, `topic_list_cate_${cate.cateId}_p${page}.json`), () =>
            this.http.getJson('topic/list', { page, classId: cate.cateId }), this.opts.refresh, this.opts.incremental,
          this.adaptiveTopicPages ? validPagedResponse : undefined)
          const data = res.result?.data ?? []
          for (const topic of data) {
            if (typeof topic.id === 'number')
              byId.set(topic.id, topic)
          }
          errors = 0
          if (data.length === 0) {
            if (++empty >= 2)
              break
          }
          else {
            empty = 0
          }
        }
        catch (error) {
          empty = 0
          errors = this.notePageFailure('topic-list', `${cate.cateId}:${page}`, error, errors)
          if (errors >= SiteCrawler.pageErrorLimit)
            break
        }
      }
      if (empty < 2)
        complete = false
    }
    this.topics = [...byId.values()]
    for (const topic of includeDetails ? this.topics : []) {
      try {
        const res = await this.cachedJson<ApiResponse<TopicRecord>>(path.join(this.apiDir, `topic_${topic.id}.json`), () =>
          this.http.getJson('topic/detail', { id: topic.id }))
        if (res.result)
          this.enqueueTopicMedia(res.result, topic.id)
      }
      catch (error) {
        this.recordFailure('topic', topic.id, error)
      }
    }
    this.log(`[${this.host}] topics: ${this.topics.length}`)
    return complete
  }

  private async previousTopicBaselines(): Promise<Map<number, TopicScanBaseline>> {
    const summary = await this.safeJson<{ status?: string; sites?: SiteReport[] }>(path.join(this.opts.outDir, 'summary.json'))
    const baselines = new Map<number, TopicScanBaseline>()
    if ((summary?.status !== 'published' && summary?.status !== 'unchanged') || !Array.isArray(summary.sites))
      return baselines
    const reports = summary.sites.find(site => site?.site === this.host)?.topicPagination
    if (!Array.isArray(reports)) return baselines
    const now = Date.now()
    for (const report of reports) {
      // A shortened scan cannot qualify the next run. Scheduled scans alternate at most once.
      if (report?.mode !== 'full' || !Number.isSafeInteger(report.topicId)
        || typeof report.baseline?.fullAt !== 'string' || typeof report.baseline.pagination !== 'string')
        continue
      const age = now - Date.parse(report.baseline.fullAt)
      if (age >= 0 && age < TOPIC_FULL_SCAN_INTERVAL_MS)
        baselines.set(report.topicId, report.baseline)
    }
    return baselines
  }

  private async scanTopicPosts(topicId: number, track: boolean, previous?: TopicScanBaseline): Promise<TopicScanReport> {
    const topicOnly = new Set<number>()
    let empty = 0
    let errors = 0
    let hadErrors = false
    let pages = 0
    let pagination: string | undefined
    for (let page = 1; page <= this.opts.maxListPages; page++) {
      pages++
      const file = path.join(this.apiDir, `list_topic_${topicId}_p${page}.json`)
      let res: ApiResponse<Paged<{ id: number }>>
      try {
        res = await this.cachedJson(file, () => this.http.postJson('post/getListByTopicId', {
          topicId,
          page,
          size: 16,
        }), this.opts.refresh, this.opts.incremental, this.adaptiveTopicPages ? validPagedResponse : undefined)
      }
      catch (error) {
        empty = 0
        hadErrors = true
        errors = this.notePageFailure('topic-posts', `${topicId}:${page}`, error, errors)
        if (errors >= SiteCrawler.pageErrorLimit)
          break
        continue
      }
      errors = 0
      const data = res.result?.data ?? []
      if (track && page === 1 && res.result)
        pagination = topicPaginationKey(res.result)
      const currentPage = res.result?.current_page
      if (track && currentPage !== undefined && Number(currentPage) !== page)
        hadErrors = true
      for (const post of data) {
        if (typeof post?.id !== 'number') {
          if (track) hadErrors = true
          continue
        }
        this.postIds.add(post.id)
        if (track && !this.listedPosts.has(post.id))
          topicOnly.add(post.id)
      }
      empty = data.length ? 0 : empty + 1
      if (empty >= 2) break
      if (page === TOPIC_PREFIX_PAGES && previous && pagination === previous.pagination && !topicOnly.size && !hadErrors)
        return { topicId, pages, mode: 'prefix', topicOnlyIds: 0 }
    }
    const complete = empty >= 2 && !hadErrors
    const baseline = track && complete && pages > TOPIC_PREFIX_PAGES && !topicOnly.size && pagination
      ? { fullAt: new Date().toISOString(), pagination }
      : undefined
    return { topicId, pages, mode: complete ? 'full' : 'incomplete', topicOnlyIds: topicOnly.size, baseline }
  }

  private async enumeratePostIds(topicDirectoryComplete = false): Promise<TopicScanReport[] | undefined> {
    const add = (post: { id: number }) => {
      if (typeof post.id === 'number')
        this.postIds.add(post.id)
    }

    let emptyStreak = 0
    let listErrors = 0
    for (let page = 1; page <= this.opts.maxListPages; page++) {
      const file = path.join(this.apiDir, `list_lastPostNew_p${page}.json`)
      let data: LastPostNewItem[]
      try {
        const res = await this.cachedJson(file, () => this.http.getJson<LastPostNewResponse>('post/lastPostNew', { page, keyword: '' }),
          this.opts.refresh, this.opts.incremental, page => String(page?.code) === '0' && Array.isArray(page.result?.data))
        data = res.result!.data
      }
      catch (error) {
        emptyStreak = 0
        listErrors = this.notePageFailure('list', page, error, listErrors)
        if (listErrors >= SiteCrawler.pageErrorLimit)
          break
        continue
      }
      listErrors = 0
      for (const post of data) {
        add(post)
        if (typeof post.id === 'number')
          this.listedPosts.set(post.id, post)
      }
      if (data.length === 0) {
        emptyStreak++
        if (emptyStreak >= 2)
          break
      }
      else {
        emptyStreak = 0
      }
      if (page % 25 === 0)
        this.log(`[${this.host}] list pages scanned: ${page}, ids: ${this.postIds.size}`)
    }

    const trackTopics = this.adaptiveTopicPages
    const canReuseBaseline = trackTopics && topicDirectoryComplete && emptyStreak >= 2 && this.failures.length === 0
    const baselines = canReuseBaseline ? await this.previousTopicBaselines() : undefined
    const topicPagination: TopicScanReport[] = []
    for (const topic of this.topics) {
      const scan = await this.scanTopicPosts(topic.id, trackTopics, baselines?.get(topic.id))
      if (trackTopics) {
        if (!canReuseBaseline) delete scan.baseline
        topicPagination.push(scan)
        this.log(`[${this.host}] topic ${topic.id} pagination: ${scan.mode}, pages=${scan.pages}, topic-only IDs=${scan.topicOnlyIds}`)
      }
      this.log(`[${this.host}] topic ${topic.id} scanned, ids: ${this.postIds.size}`)
    }

    try {
      const hot = await this.cachedJson<{ hotPost?: Array<{ id: number }> }>(path.join(this.apiDir, 'post_hotPost.json'), () =>
        this.http.getJson('post/hotPost', { page: 1 }), this.opts.refresh, this.opts.incremental)
      for (const post of hot.hotPost ?? [])
        add(post)
    }
    catch (error) {
      this.recordFailure('hot-post', 1, error)
    }
    return trackTopics ? topicPagination : undefined
  }

  private async crawlVideoList(): Promise<void> {
    for (const order of [0, 1]) {
      let errors = 0
      for (let page = 1; page <= this.opts.maxListPages; page++) {
        const file = path.join(this.apiDir, `video_list_o${order}_p${page}.json`)
        let res: ApiResponse<Paged<Record<string, unknown>>>
        try {
          res = await this.cachedJson(file, () => this.http.postJson('post/videoList', { page, order }))
        }
        catch (error) {
          errors = this.notePageFailure('video-list', `${order}:${page}`, error, errors)
          if (errors >= SiteCrawler.pageErrorLimit)
            break
          continue
        }
        errors = 0
        const data = res.result?.data ?? []
        if (data.length === 0)
          break
        for (const item of data) {
          const src = item.src ?? item.video ?? item.url
          const id = item.id ?? item.postId ?? item.pid ?? page
          if (typeof src === 'string' && src)
            this.enqueueMedia(src, 'video', typeof id === 'string' || typeof id === 'number' ? id : page)
        }
      }
    }
  }

  private async loadLocalPostIds(): Promise<void> {
    if (!this.opts.incremental)
      return
    for (const id of await findLocalPostIds(this.opts.outDir, this.host, this.opts.archiveRoot))
      this.localPostIds.add(id)
    this.log(`[${this.host}] local posts: ${this.localPostIds.size}`)
  }

  private async loadDeletedIds(): Promise<void> {
    const host = this.host.toLowerCase()
    this.deletedRecords = (await readDeletedPosts(this.opts.outDir, this.opts.archiveRoot)).filter(post => post.site.toLowerCase() === host)
    for (const post of this.deletedRecords)
      this.deletedIds.add(post.id)
  }

  private rememberRecovered(post: object): void {
    const saved = savedPostResult(post)
    if (!saved || typeof saved.id !== 'number')
      return
    const list = this.recoveredPosts.get(saved.id) ?? []
    list.push(saved)
    this.recoveredPosts.set(saved.id, list)
  }

  private async loadDetailVersions(): Promise<void> {
    const dir = path.join(this.apiDir, 'posts')
    let names: string[] = []
    try {
      names = await fs.readdir(dir)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
      return
    }
    const versions = new Map<number, Record<string, unknown>[]>()
    for (const name of names) {
      const match = DETAIL_NAME.exec(name)
      if (!match)
        continue
      const id = Number(match[1])
      let saved: Record<string, unknown> | null
      try {
        const data = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))
        saved = validDetail(data, id, match[2]) ? savedPostResult(data) : null
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        if (!(error instanceof SyntaxError)) throw error
        saved = null
      }
      if (!saved) {
        if (!match[2]) this.invalidOriginals.add(id)
        continue
      }
      const marked = match[2]
      if (this.opts.downloadMedia && this.publicDetail(saved) && Array.isArray(saved.media)) {
        const deleted = this.deletionRecords(id).some(record => record.contentKey
          ? record.contentKey === (marked ?? contentKey(saved))
          : !marked)
        if (!deleted) {
          for (const value of saved.media) {
            const url = normalizeMediaValue(value)
            if (url)
              this.enqueueMedia(url, 'image', id)
          }
        }
      }
      const list = versions.get(id) ?? []
      list.push(saved)
      versions.set(id, list)
    }
    this.detailVersions = versions
  }

  private deletionRecords(id: number): DeletedPost[] {
    return this.deletedRecords.filter(record => record.id === id)
  }

  private savedSnapshots(id: number): Record<string, unknown>[] {
    const details = this.detailVersions.get(id) ?? []
    if (details.length > 0)
      return details
    return this.recoveredPosts.get(id) ?? []
  }

  private deletionSnapshots(id: number): Record<string, unknown>[] {
    return [
      ...(this.detailVersions.get(id) ?? []),
      ...(this.recoveredPosts.get(id) ?? []),
    ]
  }

  private detailMatchesLive(id: number): boolean {
    const live = this.listedPosts.get(id)
    if (!live)
      return false
    return (this.detailVersions.get(id) ?? []).some(version => changedListFields(live, version).length === 0)
  }

  private classifyListed(id: number): 'deleted' | 'unchanged' | 'new-version' | 'fetch' {
    const live = this.listedPosts.get(id)
    const records = this.deletionRecords(id)
    if (live && this.detailMatchesLive(id))
      return 'unchanged'
    if (live && listedVersionDeleted(live, records, this.deletionSnapshots(id)))
      return 'deleted'
    if (!live && records.some(record => !record.contentKey))
      return 'deleted'
    if (this.invalidOriginals.has(id) && !records.length && !this.detailVersions.has(id))
      return 'fetch'
    if (!live)
      return records.length || this.localPostIds.has(id) ? 'new-version' : 'fetch'
    if (!this.localPostIds.has(id))
      return records.length ? 'new-version' : 'fetch'
    const baseline = this.savedSnapshots(id)
    if (baseline.length === 0)
      return records.length ? 'new-version' : 'unchanged'
    if (baseline.some(version => changedListFields(live, version).length === 0))
      return 'unchanged'
    return 'new-version'
  }

  private changedFields(id: number): string[] {
    const live = this.listedPosts.get(id)
    if (!live)
      return []
    const diffs = this.savedSnapshots(id).map(version => changedListFields(live, version))
    diffs.sort((left, right) => left.length - right.length)
    return diffs[0] ?? []
  }

  private async crawlPost(id: number, asNewVersion = false): Promise<void> {
    if (!asNewVersion && (this.deletedIds.has(id) || (!this.invalidOriginals.has(id) && (this.postIdsDone.has(id) || this.localPostIds.has(id)))))
      return
    const dir = path.join(this.apiDir, 'posts')
    let res: PostDetailResponse
    try {
      if (asNewVersion) {
        res = await this.http.getJson<PostDetailResponse>('post/detail', { id })
        if (res.code !== 0 || res.result?.id !== id)
          throw new Error(`code=${res.code} ${res.msg ?? ''}`)
        const key = contentKey(res.result)
        if (this.deletionRecords(id).some(record => record.contentKey === key))
          return
        if (this.savedSnapshots(id).some(saved => contentKey(saved) === key))
          return
        const file = path.join(dir, `post_${id}_${key}.json`)
        if (await writeIfAbsent(this.outputPath(file), `${JSON.stringify(res, null, 1)}\n`))
          this.stats.newVersions++
      }
      else {
        res = await this.cachedJson(path.join(dir, `post_${id}.json`), () => this.http.getJson<PostDetailResponse>('post/detail', { id }),
          this.opts.refresh, false, data => data?.code === 0 && data.result?.id === id)
      }
    }
    catch (error) {
      this.stats.postsFailed++
      this.recordFailure('post', id, error)
      return
    }
    const post = res.result!
    if (post.userInfo)
      this.collectUser(post.userInfo, 'post')
    this.enqueuePostMedia(post)
    if (!asNewVersion && !await this.finishPostComments(post)) return
    this.postIdsDone.add(id)
    this.stats.posts++
    if (this.stats.posts % 25 === 0)
      this.log(`[${this.host}] posts: ${this.stats.posts}/${this.postIds.size}, comments: ${this.stats.comments}, media: ${this.stats.mediaDiscovered}`)
  }

  private async resumeComments(id: number, key: string): Promise<void> {
    const saved = this.detailVersions.get(id)?.find(row => contentKey(row) === key)
    if (!saved || this.deletionRecords(id).some(row => !row.contentKey || row.contentKey === key)) {
      this.pendingComments.delete(id)
      return
    }
    // Comments carry only the numeric ID. Confirm its owner before continuing an older page.
    try {
      const current = await this.http.getJson<PostDetailResponse>('post/detail', { id })
      if (current.code !== 0 || current.result?.id !== id)
        throw new Error(`code=${current.code} ${current.msg ?? ''}`)
      if (contentKey(current.result) !== key) {
        this.log(`[${this.host}] 帖子 ${id} 已换版，停止补抓旧版评论`)
        this.pendingComments.delete(id)
        return
      }
    }
    catch (error) {
      this.stats.postsFailed++
      this.recordFailure('post-comments', id, error)
      return
    }
    await this.finishPostComments({ ...saved, id })
  }

  private async finishPostComments(post: { id: number }): Promise<boolean> {
    const id = post.id
    try {
      await this.crawlComments(id)
    }
    catch (error) {
      this.pendingComments.set(id, contentKey(post))
      this.stats.postsFailed++
      this.recordFailure('post-comments', id, error)
      return false
    }
    if (!this.postIdsDone.has(id)) await this.postsFile.append(post)
    this.postIdsDone.add(id)
    this.pendingComments.delete(id)
    return true
  }

  private async crawlComments(postId: number): Promise<void> {
    for (let page = 1; page <= this.opts.maxCommentPages; page++) {
      const file = path.join(this.apiDir, 'comments', `post_${postId}_p${page}.json`)
      let res: ApiResponse<Paged<CommentRecord>>
      try {
        res = await this.cachedJson(file, () => this.http.getJson('comment/list', { postId, page }),
          this.opts.refresh, false, validPagedResponse<CommentRecord>)
      }
      catch (error) {
        this.recordFailure('comment', `${postId}:${page}`, error)
        throw error
      }
      const data = res.result?.data ?? []
      if (data.length === 0)
        return
      let added = 0
      for (const comment of data) {
        const key = String(comment.id)
        if (this.commentIdsDone.has(key))
          continue
        this.commentIdsDone.add(key)
        this.stats.comments++
        added++
        await this.commentsFile.append(comment)
        if (comment.userInfo)
          this.collectUser(comment.userInfo, 'comment')
        this.enqueueCommentMedia(comment)
      }
      if (added === 0 && !this.pendingComments.has(postId))
        return
    }
  }

  private collectUser(info: PostDetailUser | NonNullable<CommentRecord['userInfo']>, source: string): void {
    const uid = Number(info.uid)
    if (!Number.isFinite(uid) || uid <= 0)
      return
    const prev = this.users.get(uid) ?? { uid }
    const next: Record<string, unknown> = { ...prev }
    for (const [key, value] of Object.entries(info)) {
      if (value !== null && value !== undefined && value !== '' && value !== ' ')
        next[key] = value
    }
    const counts = (next.counts as Record<string, number> | undefined) ?? { post: 0, comment: 0 }
    counts[source] = (counts[source] ?? 0) + 1
    next.counts = counts
    this.users.set(uid, next)
  }

  private async writeUsers(): Promise<void> {
    const existing = await readJsonl<Record<string, unknown>>(path.join(this.baseDir, 'users.jsonl'))
    const merged = new Map<number, Record<string, unknown>>()
    for (const user of existing) {
      const uid = Number(user.uid)
      if (Number.isFinite(uid))
        merged.set(uid, user)
    }
    for (const [uid, user] of this.users) {
      const prev = merged.get(uid)
      merged.set(uid, prev ? { ...prev, ...user } : user)
    }
    const file = this.outputPath(path.join(this.baseDir, 'users.jsonl'))
    if (this.opts.incremental) {
      const seen = new Set<number>()
      for (const user of existing) {
        const uid = Number(user.uid)
        if (Number.isFinite(uid))
          seen.add(uid)
      }
      for (const [uid, user] of this.users) {
        if (seen.has(uid))
          continue
        seen.add(uid)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.appendFile(file, `${JSON.stringify(user)}\n`)
      }
      return
    }
    const lines = [...merged.values()].map(user => JSON.stringify(user)).join('\n')
    await fs.writeFile(file, lines ? `${lines}\n` : '')
  }

  private enqueueTopicMedia(topic: { coverImage?: unknown; bgImage?: unknown }, topicId: number): void {
    for (const [kind, value] of [['topic-cover', topic.coverImage], ['topic-bg', topic.bgImage]] as const) {
      const normalized = normalizeMediaValue(value)
      if (normalized)
        this.enqueueMedia(normalized, kind, topicId)
    }
  }

  private enqueuePostMedia(post: PostDetail): void {
    for (const [kind, list] of [['image', post.media], ['video', post.video], ['avatar', post.avatar]] as const) {
      for (const value of list ?? []) {
        const normalized = normalizeMediaValue(value)
        if (normalized)
          this.enqueueMedia(normalized, kind, post.id)
      }
    }
    const avatar = normalizeMediaValue(post.userInfo?.avatar)
    if (avatar)
      this.enqueueMedia(avatar, 'user-avatar', post.id)
    if (post.topicInfo)
      this.enqueueTopicMedia(post.topicInfo, post.id)
  }

  private enqueueCommentMedia(comment: CommentRecord): void {
    const img = normalizeMediaValue(comment.img)
    if (img)
      this.enqueueMedia(img, 'comment-image', comment.id)
    const avatar = normalizeMediaValue(comment.userInfo?.avatar)
    if (avatar)
      this.enqueueMedia(avatar, 'user-avatar', comment.id)
  }

  private enqueueMedia(rawUrl: string, kind: string, sourceId: string | number): MediaItem | undefined {
    if (kind === 'video' && !this.opts.includeVideo)
      return
    let url: URL
    try {
      url = new URL(rawUrl, `https://${this.host}/`)
    }
    catch {
      return
    }
    if (!/^https?:$/.test(url.protocol))
      return
    const key = url.toString()
    const existing = this.mediaSeen.get(key)
    if (existing)
      return existing
    this.stats.mediaDiscovered++

    const filePath = path.join(this.mediaDir, mediaRelativePath(url, this.host))
    const task = { url: key, filePath, kind, sourceId }
    this.mediaSeen.set(key, task)
    this.mediaTasks.push(task)
    return task
  }

  private async mediaFileStat(filePath: string): Promise<Stats | null> {
    const stat = await fs.stat(filePath).catch(() => null)
    const output = this.outputPath(filePath)
    if (this.opts.incremental || output === filePath || (stat?.isFile() && stat.size > 0))
      return stat
    return fs.stat(output).catch(() => stat)
  }

  private async downloadMedia(imageOnly = false): Promise<void> {
    const tasks = this.mediaTasks
    this.log(`[${this.host}] downloading media: ${tasks.length}`)
    let done = 0
    await this.mapLimit(tasks, this.opts.concurrency, async (task) => {
      done++
      try {
        const stat = await this.mediaFileStat(task.filePath)
        if (stat?.isFile() && stat.size > 0) {
          this.stats.mediaSkipped++
          this.stats.mediaBytes += stat.size
          return
        }
        if (stat?.isFile() && !this.opts.stageDir)
          await fs.rm(task.filePath, { force: true })
        const { bytes, contentType } = await this.http.downloadTo(task.url, this.outputPath(task.filePath), imageOnly, this.opts.incremental)
        this.stats.mediaDownloaded++
        this.stats.mediaBytes += bytes
        await this.mediaFile.append({
          url: task.url,
          path: path.relative(this.baseDir, task.filePath),
          kind: task.kind,
          sourceId: task.sourceId,
          bytes,
          contentType,
        })
      }
      catch (error) {
        this.stats.mediaFailed++
        this.recordFailure('media', task.url, error)
      }
      if (done % 100 === 0)
        this.log(`[${this.host}] media ${done}/${tasks.length} (ok=${this.stats.mediaDownloaded} skip=${this.stats.mediaSkipped} fail=${this.stats.mediaFailed})`)
    })
  }

  private notePageFailure(kind: string, id: string | number, error: unknown, streak: number): number {
    this.recordFailure(kind, id, error)
    return streak + 1
  }

  private recordFailure(kind: string, id: string | number, error: unknown): void {
    if (error instanceof FirecrawlAccountError || error instanceof SiteAuthError)
      throw error
    const message = error instanceof Error ? error.message : String(error)
    if (this.failures.length < 5000)
      this.failures.push({ kind, id, message })
    void this.failuresFile.append({ kind, id, message, time: new Date().toISOString() })
  }

  private async safeJson<T>(filePath: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf8')) as T
    }
    catch {
      return null
    }
  }

  private async mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
    let cursor = 0
    let failure: { error: unknown } | undefined
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (!failure) {
        const index = cursor++
        if (index >= items.length)
          return
        try {
          await fn(items[index], index)
        }
        catch (error) {
          failure ??= { error }
        }
      }
    })
    await Promise.all(workers)
    if (failure)
      throw failure.error
  }
}

export async function crawlSites(sites: string[], options: CrawlOptions): Promise<SiteReport[]> {
  const reports: SiteReport[] = []
  const failures: string[] = []
  const crawl = async (site: string) => {
    let report: SiteReport | undefined
    try {
      report = await new SiteCrawler(site, options).run()
      const listError = report.failures.find(failure => failure.kind === 'list')
      if (listError)
        throw new Error(`主列表抓取不完整（第 ${listError.id} 页）：${listError.message}`)
      return { report }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { report, failure: `[${site}] ${message}` }
    }
  }
  // Windows treats case variants and trailing dots/spaces as the same directory.
  const distinctDirectories = new Set(sites.map(site => site.toLowerCase().replace(/[. ]+$/, '')))
  const batchSize = options.parallelSites && options.incremental && options.stageDir && distinctDirectories.size === sites.length ? 2 : 1
  for (let index = 0; index < sites.length; index += batchSize) {
    const results = await Promise.all(sites.slice(index, index + batchSize).map(crawl))
    for (const { report, failure } of results) {
      if (report)
        reports.push(report)
      if (failure) {
        failures.push(failure)
        options.log(failure)
      }
    }
  }
  await fs.mkdir(options.outDir, { recursive: true })
  const summary = `${JSON.stringify({
    finishedAt: new Date().toISOString(),
    sites: reports, failures,
  }, null, 2)}\n`
  const summaryPath = path.join(options.stageDir ?? options.outDir, 'summary.json')
  if (options.incremental)
    await writeIfAbsent(summaryPath, summary)
  else
    await fs.writeFile(summaryPath, summary)
  if (failures.length > 0)
    throw new Error(failures.join('\n'))
  return reports
}

export async function mergePostImages(sites: string[], options: CrawlOptions): Promise<void> {
  if (options.incremental)
    throw new Error('incremental crawl cannot rewrite merged posts')
  const posts: PostImageRecord[] = []
  for (const site of new Set(sites)) {
    const crawler = new SiteCrawler(site, options)
    for (const post of await crawler.runPostImages())
      posts.push(post)
  }
  await writeMergedPostImages(posts.sort(comparePostImages), options)
}

export function comparePostImages(a: PostImageRecord, b: PostImageRecord): number {
  return b.createTime.localeCompare(a.createTime) || a.site.localeCompare(b.site) || a.id - b.id
}

export async function writeMergedPostImages(posts: PostImageRecord[], options: CrawlOptions): Promise<void> {
  await fs.mkdir(options.outDir, { recursive: true })
  const output = path.join(options.outDir, 'posts-merged.jsonl')
  const temporary = `${output}.${process.pid}.${Date.now()}.part`
  await fs.writeFile(temporary, posts.map(post => `${JSON.stringify(post)}\n`).join(''))
  try {
    await fs.rename(temporary, output)
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EEXIST') {
      await fs.rm(temporary, { force: true })
      throw error
    }
    await fs.rm(output, { force: true })
    await fs.rename(temporary, output)
  }
  options.log(`merged ${posts.length} posts -> ${output}`)
}
