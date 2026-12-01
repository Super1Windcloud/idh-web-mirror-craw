import fs from 'node:fs/promises'
import path from 'node:path'

export interface CrawlOptions {
  outDir: string
  concurrency: number
  minIntervalMs: number
  timeoutMs: number
  retries: number
  refresh: boolean
  downloadMedia: boolean
  includeVideo: boolean
  maxPosts: number
  maxCommentPages: number
  maxListPages: number
  firecrawlApiKey?: string
  log: (msg: string) => void
}

export interface SiteReport {
  site: string
  startedAt: string
  finishedAt: string
  topics: number
  postIds: number
  posts: number
  postsFailed: number
  comments: number
  users: number
  media: {
    discovered: number
    downloaded: number
    skipped: number
    failed: number
    bytes: number
  }
  failures: Array<{ kind: string; id: string | number; message: string }>
}

const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
const FIRECRAWL_SCRAPE_URL = 'https://api.firecrawl.dev/v2/scrape'

interface FirecrawlScrapeResponse {
  success?: boolean
  data?: {
    rawBase64?: string
    metadata?: { statusCode?: number }
  }
}

class FirecrawlAccountError extends Error {}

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
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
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
function normalizeMediaValue(value: unknown): string | null {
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

class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []
  private readonly limit: number

  constructor(limit: number) {
    this.limit = Math.max(1, limit)
  }

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++
      return
    }
    await new Promise<void>(resolve => this.queue.push(resolve))
  }

  release(): void {
    const next = this.queue.shift()
    if (next) {
      next()
      return
    }
    this.active--
  }
}

class HttpClient {
  readonly origin: string
  private readonly sem: Semaphore
  private readonly opts: CrawlOptions
  private nextSlot = 0

  constructor(origin: string, opts: CrawlOptions) {
    this.origin = origin
    this.opts = opts
    this.sem = new Semaphore(opts.concurrency)
  }

  private async waitTurn(): Promise<void> {
    const now = Date.now()
    const start = Math.max(now, this.nextSlot)
    this.nextSlot = start + this.opts.minIntervalMs
    if (start > now)
      await sleep(start - now)
  }

  private async fetchWithRetry(url: string, init: RequestInit = {}, extraRetryStatus = 403): Promise<Response> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.opts.retries; attempt++) {
      if (attempt > 0)
        await sleep(800 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250))

      await this.sem.acquire()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await this.waitTurn()
        const controller = new AbortController()
        timer = setTimeout(() => controller.abort(), this.opts.timeoutMs)
        const res = await fetch(url, {
          ...init,
          signal: controller.signal,
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            ...init.headers,
          },
        })
        if (res.status === 429 || res.status === extraRetryStatus || res.status >= 500) {
          const retryAfter = Number(res.headers.get('retry-after'))
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 3000 * 2 ** attempt
          this.nextSlot = Math.max(this.nextSlot, Date.now() + wait)
          await res.body?.cancel()
          throw new Error(`HTTP ${res.status}`)
        }
        return res
      }
      catch (error) {
        lastError = error
      }
      finally {
        clearTimeout(timer)
        this.sem.release()
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  async getJson<T = any>(apiPath: string, query?: Record<string, string | number>): Promise<T> {
    const url = new URL(`/api/app/${apiPath}`, this.origin)
    for (const [key, value] of Object.entries(query ?? {}))
      url.searchParams.set(key, String(value))
    if (this.opts.firecrawlApiKey) {
      const text = await this.scrapeJson(url, this.opts.firecrawlApiKey)
      return this.parseJson<T>(text, url)
    }
    const res = await this.fetchWithRetry(url.toString(), {
      headers: { Accept: 'application/json' },
    })
    return this.parseJson<T>(await res.text(), url)
  }

  async postJson<T = any>(apiPath: string, body: Record<string, unknown> = {}): Promise<T> {
    const url = new URL(`/api/app/${apiPath}`, this.origin)
    const res = await this.fetchWithRetry(url.toString(), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    return this.parseJson<T>(await res.text(), url)
  }

  private async scrapeJson(url: URL, apiKey: string): Promise<string> {
    const res = await this.fetchWithRetry(FIRECRAWL_SCRAPE_URL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url: url.toString(),
        formats: ['rawBase64'],
        headers: { Accept: 'application/json' },
        maxAge: 0,
        timeout: Math.max(1000, Math.min(300_000, this.opts.timeoutMs)),
      }),
    }, 408)
    if (!res.ok) {
      await res.body?.cancel()
      if (res.status === 401)
        throw new FirecrawlAccountError('Firecrawl HTTP 401: check the API key in .env')
      if (res.status === 402)
        throw new FirecrawlAccountError('Firecrawl HTTP 402: insufficient credits or billing setup required')
      throw new Error(`Firecrawl HTTP ${res.status} for ${url.pathname}`)
    }

    const result = await res.json() as FirecrawlScrapeResponse
    const status = result.data?.metadata?.statusCode
    if (status !== undefined && (status < 200 || status >= 300))
      throw new Error(`Firecrawl target HTTP ${status} for ${url.pathname}`)
    const raw = result.data?.rawBase64
    if (result.success !== true || typeof raw !== 'string' || !raw)
      throw new Error(`Firecrawl did not return a response body for ${url.pathname}`)
    return Buffer.from(raw, 'base64').toString('utf8')
  }

  private parseJson<T>(text: string, url: URL): T {
    try {
      const data = JSON.parse(text) as T & { code?: number; msg?: string }
      if (data && typeof data === 'object' && data.code === 500)
        throw new Error(`API error: ${data.msg ?? 'code 500'}`)
      return data
    }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('API error'))
        throw error
      throw new Error(`Invalid JSON from ${url.pathname}: ${text.slice(0, 120)}`)
    }
  }

  async downloadTo(url: string, filePath: string, imageOnly = false): Promise<{ bytes: number; contentType: string }> {
    const res = await this.fetchWithRetry(url, { headers: { Accept: '*/*' } })
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`HTTP ${res.status}`)
    }
    const contentType = res.headers.get('content-type') ?? ''
    if (contentType.includes('text/html') || contentType.includes('application/json')
      || (imageOnly && !contentType.toLowerCase().startsWith('image/'))) {
      await res.body?.cancel()
      throw new Error(`Unexpected content-type ${contentType}`)
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.part`
    const handle = await fs.open(tmpPath, 'w')
    let bytes = 0
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        await handle.write(chunk)
        bytes += chunk.byteLength
      }
    }
    finally {
      await handle.close()
    }
    if (bytes === 0) {
      await fs.rm(tmpPath, { force: true })
      throw new Error('Empty body')
    }
    await fs.rename(tmpPath, filePath)
    return { bytes, contentType }
  }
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

interface PostRecord {
  id: number
  uid: number
  topicId: number
  content?: string
  media?: string[]
  video?: string[]
  avatar?: string[]
  userInfo?: { uid?: number; username?: string; avatar?: string; intro?: string; vip?: number; level?: number; gender?: number }
  topicInfo?: { id?: number; topicName?: string; coverImage?: string; bgImage?: string }
  [key: string]: unknown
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

interface PostImageRecord {
  site: string
  id: number
  createTime: string
  title: string
  content: string
  images: Array<{ url: string; path: string | null }>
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
  readonly host: string
  readonly baseDir: string
  private readonly apiDir: string
  private readonly mediaDir: string
  private readonly opts: CrawlOptions
  private readonly http: HttpClient
  private readonly log: (msg: string) => void
  private readonly postsFile: JsonlFile
  private readonly commentsFile: JsonlFile
  private readonly usersFile: JsonlFile
  private readonly mediaFile: JsonlFile
  private readonly failuresFile: JsonlFile

  private readonly postIds = new Set<number>()
  private readonly postIdsDone = new Set<number>()
  private readonly commentIdsDone = new Set<string>()
  private readonly users = new Map<number, Record<string, unknown>>()
  private readonly mediaTasks: MediaItem[] = []
  private readonly mediaSeen = new Map<string, MediaItem>()
  private readonly failures: SiteReport['failures'] = []
  private topics: TopicRecord[] = []

  private stats = {
    posts: 0,
    postsFailed: 0,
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
    this.baseDir = path.join(opts.outDir, host)
    this.apiDir = path.join(this.baseDir, 'api')
    this.mediaDir = path.join(this.baseDir, 'media')
    this.http = new HttpClient(`https://${host}`, opts)
    this.postsFile = new JsonlFile(path.join(this.baseDir, 'posts.jsonl'))
    this.commentsFile = new JsonlFile(path.join(this.baseDir, 'comments.jsonl'))
    this.usersFile = new JsonlFile(path.join(this.baseDir, 'users.jsonl'))
    this.mediaFile = new JsonlFile(path.join(this.baseDir, 'media-manifest.jsonl'))
    this.failuresFile = new JsonlFile(path.join(this.baseDir, 'failures.jsonl'))
  }

  async run(): Promise<SiteReport> {
    const startedAt = new Date().toISOString()
    this.log(`[${this.host}] start -> ${this.baseDir}`)
    await fs.mkdir(this.apiDir, { recursive: true })
    await this.loadState()

    await this.fetchStaticInfo()
    await this.fetchTopics()
    await this.enumeratePostIds()
    await this.crawlVideoList()

    let ids = [...this.postIds]
    if (this.opts.maxPosts > 0)
      ids = ids.slice(0, this.opts.maxPosts)
    this.log(`[${this.host}] posts to fetch: ${ids.length} (already done: ${this.postIdsDone.size})`)

    await this.mapLimit(ids, this.opts.concurrency, async (id) => {
      await this.crawlPost(id)
    })

    if (this.opts.downloadMedia)
      await this.downloadMedia()

    await this.postsFile.flush()
    await this.commentsFile.flush()
    await this.usersFile.flush()
    await this.mediaFile.flush()
    await this.failuresFile.flush()
    await this.writeUsers()

    const report: SiteReport = {
      site: this.host,
      startedAt,
      finishedAt: new Date().toISOString(),
      topics: this.topics.length,
      postIds: this.postIds.size,
      posts: this.postIdsDone.size,
      postsFailed: this.stats.postsFailed,
      comments: this.commentIdsDone.size,
      users: this.users.size,
      media: {
        discovered: this.stats.mediaDiscovered,
        downloaded: this.stats.mediaDownloaded,
        skipped: this.stats.mediaSkipped,
        failed: this.stats.mediaFailed,
        bytes: this.stats.mediaBytes,
      },
      failures: this.failures,
    }
    await fs.writeFile(path.join(this.baseDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    this.log(`[${this.host}] done: posts=${report.posts} comments=${report.comments} users=${report.users} media=${report.media.downloaded}/${report.media.discovered}`)
    return report
  }

  async runPostImages(): Promise<PostImageRecord[]> {
    this.log(`[${this.host}] discovering public posts`)
    await fs.mkdir(this.apiDir, { recursive: true })
    await this.fetchStaticInfo(true)
    await this.fetchTopics(false)
    await this.enumeratePostIds()
    if (this.failures.length) {
      await this.failuresFile.flush()
      throw new Error(`[${this.host}] post discovery incomplete: ${this.failures[0].message}`)
    }

    const previous = await readJsonl<PostRecord>(path.join(this.baseDir, 'posts.jsonl'))
    const saved = new Map(previous.map(post => [post.id, post]))
    const detailDir = path.join(this.apiDir, 'posts')
    const detailFiles = await fs.readdir(detailDir).catch((error) => {
      if (error.code === 'ENOENT')
        return []
      throw error
    })
    const candidates = new Set([...this.postIds, ...saved.keys()])
    for (const file of detailFiles) {
      const match = /^post_(\d+)\.json$/.exec(file)
      if (match)
        candidates.add(Number(match[1]))
    }
    const ids = [...candidates]
    const limit = this.opts.maxPosts > 0 ? this.opts.maxPosts : ids.length
    const posts: PostImageRecord[] = []
    await this.mapLimit(ids.slice(0, limit), this.opts.concurrency, async (id) => {
      const listed = this.postIds.has(id)
      let post = listed ? saved.get(id) : undefined
      if (!post) {
        try {
          const file = path.join(detailDir, `post_${id}.json`)
          const response = await this.cachedJson<ApiResponse<PostRecord>>(file, () => this.http.getJson('post/detail', { id }), !listed)
          if (response.code !== 0 || response.result?.id !== id)
            throw new Error(`code=${response.code} ${response.msg ?? ''}`)
          post = response.result
        }
        catch (error) {
          this.stats.postsFailed++
          this.recordFailure('post', id, error)
          return
        }
      }
      if ((post.status != null && String(post.status) !== '0') || (post.isPrivate != null && String(post.isPrivate) !== '0'))
        return
      const images = new Map<string, PostImageRecord['images'][number]>()
      for (const value of Array.isArray(post.media) ? post.media : []) {
        const normalized = normalizeMediaValue(value)
        const task = normalized ? this.enqueueMedia(normalized, 'image', id) : undefined
        if (task)
          images.set(task.url, { url: task.url, path: path.relative(this.opts.outDir, task.filePath) })
      }
      const title = typeof post.title === 'string' ? post.title : ''
      const content = typeof post.content === 'string' ? post.content : ''
      if (title || content || images.size) {
        posts.push({
          site: this.host,
          id,
          createTime: typeof post.createTime === 'string' ? post.createTime : '',
          title,
          content,
          images: [...images.values()],
        })
      }
    })

    if (this.opts.downloadMedia)
      await this.downloadMedia(true)
    await this.mediaFile.flush()
    await this.failuresFile.flush()

    const local = new Set<string>()
    await this.mapLimit(this.mediaTasks, this.opts.concurrency, async ({ filePath }) => {
      const stat = await fs.stat(filePath).catch(() => null)
      if (stat?.isFile() && stat.size > 0)
        local.add(path.relative(this.opts.outDir, filePath))
    })
    for (const post of posts) {
      for (const image of post.images) {
        if (image.path && !local.has(image.path))
          image.path = null
      }
    }
    this.log(`[${this.host}] posts=${posts.length}/${ids.length} listed=${this.postIds.size} post-errors=${this.stats.postsFailed} `
      + `images=${local.size}/${this.mediaTasks.length} downloaded=${this.stats.mediaDownloaded} failures=${this.failures.length}`)
    return posts
  }

  private async loadState(): Promise<void> {
    const posts = await readJsonl<PostRecord>(path.join(this.baseDir, 'posts.jsonl'))
    for (const post of posts) {
      if (typeof post.id === 'number')
        this.postIdsDone.add(post.id)
      this.enqueuePostMedia(post)
    }
    const comments = await readJsonl<CommentRecord>(path.join(this.baseDir, 'comments.jsonl'))
    for (const comment of comments) {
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

  private async cachedJson<T>(filePath: string, loader: () => Promise<T>, refresh = this.opts.refresh): Promise<T> {
    if (!refresh) {
      try {
        const text = await fs.readFile(filePath, 'utf8')
        return JSON.parse(text) as T
      }
      catch {
        // fall through to network
      }
    }
    const data = await loader()
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, `${JSON.stringify(data, null, 1)}\n`)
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
      try {
        await this.cachedJson(path.join(this.apiDir, file), load)
      }
      catch (error) {
        this.recordFailure('static', file, error)
      }
    }
  }

  private async fetchTopics(includeDetails = true): Promise<void> {
    const hot = await this.safeJson<ApiResponse<TopicRecord[]>>(path.join(this.apiDir, 'topic_hot.json'))
    const classList = await this.safeJson<ApiResponse<Array<{ cateId: number; cateName: string }>>>(path.join(this.apiDir, 'topic_classList.json'))
    const byId = new Map<number, TopicRecord>()
    for (const topic of hot?.result ?? []) {
      if (typeof topic.id === 'number')
        byId.set(topic.id, topic)
    }
    for (const cate of classList?.result ?? []) {
      let empty = 0
      for (let page = 1; page <= this.opts.maxListPages; page++) {
        try {
          const res = await this.cachedJson<ApiResponse<Paged<TopicRecord>>>(path.join(this.apiDir, `topic_list_cate_${cate.cateId}_p${page}.json`), () =>
            this.http.getJson('topic/list', { page, classId: cate.cateId }))
          const data = res.result?.data ?? []
          for (const topic of data) {
            if (typeof topic.id === 'number')
              byId.set(topic.id, topic)
          }
          if (data.length === 0) {
            if (++empty >= 2)
              break
          }
          else {
            empty = 0
          }
        }
        catch (error) {
          this.recordFailure('topic-list', `${cate.cateId}:${page}`, error)
          break
        }
      }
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
  }

  private async enumeratePostIds(): Promise<void> {
    const add = (post: PostRecord) => {
      if (typeof post.id === 'number')
        this.postIds.add(post.id)
    }

    let emptyStreak = 0
    for (let page = 1; page <= this.opts.maxListPages; page++) {
      const file = path.join(this.apiDir, `list_lastPostNew_p${page}.json`)
      let res: ApiResponse<Paged<PostRecord>>
      try {
        res = await this.cachedJson(file, () => this.http.getJson('post/lastPostNew', { page, keyword: '' }))
      }
      catch (error) {
        this.recordFailure('list', page, error)
        break
      }
      const data = res.result?.data ?? []
      for (const post of data)
        add(post)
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

    for (const topic of this.topics) {
      let empty = 0
      for (let page = 1; page <= this.opts.maxListPages; page++) {
        const file = path.join(this.apiDir, `list_topic_${topic.id}_p${page}.json`)
        let res: ApiResponse<Paged<PostRecord>>
        try {
          res = await this.cachedJson(file, () => this.http.postJson('post/getListByTopicId', {
            topicId: topic.id,
            page,
            size: 16,
          }))
        }
        catch (error) {
          this.recordFailure('topic-posts', `${topic.id}:${page}`, error)
          break
        }
        const data = res.result?.data ?? []
        for (const post of data)
          add(post)
        if (data.length === 0) {
          if (++empty >= 2)
            break
        }
        else {
          empty = 0
        }
      }
      this.log(`[${this.host}] topic ${topic.id} scanned, ids: ${this.postIds.size}`)
    }

    try {
      const hot = await this.cachedJson<{ hotPost?: PostRecord[] }>(path.join(this.apiDir, 'post_hotPost.json'), () =>
        this.http.getJson('post/hotPost', { page: 1 }))
      for (const post of hot.hotPost ?? [])
        add(post)
    }
    catch (error) {
      this.recordFailure('hot-post', 1, error)
    }
  }

  private async crawlVideoList(): Promise<void> {
    for (const order of [0, 1]) {
      for (let page = 1; page <= this.opts.maxListPages; page++) {
        const file = path.join(this.apiDir, `video_list_o${order}_p${page}.json`)
        let res: ApiResponse<Paged<Record<string, unknown>>>
        try {
          res = await this.cachedJson(file, () => this.http.postJson('post/videoList', { page, order }))
        }
        catch (error) {
          this.recordFailure('video-list', `${order}:${page}`, error)
          break
        }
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

  private async crawlPost(id: number): Promise<void> {
    if (this.postIdsDone.has(id))
      return
    const file = path.join(this.apiDir, 'posts', `post_${id}.json`)
    let res: ApiResponse<PostRecord>
    try {
      res = await this.cachedJson(file, () => this.http.getJson('post/detail', { id }))
    }
    catch (error) {
      this.stats.postsFailed++
      this.recordFailure('post', id, error)
      return
    }
    if (res.code !== 0 || !res.result) {
      this.stats.postsFailed++
      this.recordFailure('post', id, new Error(`code=${res.code} ${res.msg ?? ''}`))
      return
    }
    const post = res.result
    if (post.userInfo)
      this.collectUser(post.userInfo, 'post')
    this.enqueuePostMedia(post)
    try {
      await this.crawlComments(id)
    }
    catch (error) {
      this.stats.postsFailed++
      this.recordFailure('post-comments', id, error)
      return
    }
    this.postIdsDone.add(id)
    this.stats.posts++
    await this.postsFile.append(post)
    if (this.stats.posts % 25 === 0)
      this.log(`[${this.host}] posts: ${this.stats.posts}/${this.postIds.size}, comments: ${this.stats.comments}, media: ${this.stats.mediaDiscovered}`)
  }

  private async crawlComments(postId: number): Promise<void> {
    for (let page = 1; page <= this.opts.maxCommentPages; page++) {
      const file = path.join(this.apiDir, 'comments', `post_${postId}_p${page}.json`)
      let res: ApiResponse<Paged<CommentRecord>>
      try {
        res = await this.cachedJson(file, () => this.http.getJson('comment/list', { postId, page }))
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
      if (added === 0)
        return
    }
  }

  private collectUser(info: NonNullable<PostRecord['userInfo']>, source: string): void {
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
    const lines = [...merged.values()].map(user => JSON.stringify(user)).join('\n')
    await fs.writeFile(path.join(this.baseDir, 'users.jsonl'), lines ? `${lines}\n` : '')
  }

  private enqueueTopicMedia(topic: { coverImage?: unknown; bgImage?: unknown }, topicId: number): void {
    for (const [kind, value] of [['topic-cover', topic.coverImage], ['topic-bg', topic.bgImage]] as const) {
      const normalized = normalizeMediaValue(value)
      if (normalized)
        this.enqueueMedia(normalized, kind, topicId)
    }
  }

  private enqueuePostMedia(post: PostRecord): void {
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

    let relative: string
    if (url.origin === `https://${this.host}`) {
      relative = url.pathname.replace(/^\/+/, '')
    }
    else {
      relative = path.join('external', sanitizeSegment(url.host), url.pathname.replace(/^\/+/, ''))
    }
    const filePath = path.join(this.mediaDir, relative.split('/').map(sanitizeSegment).join('/'))
    const task = { url: key, filePath, kind, sourceId }
    this.mediaSeen.set(key, task)
    this.mediaTasks.push(task)
    return task
  }

  private async downloadMedia(imageOnly = false): Promise<void> {
    const tasks = this.mediaTasks
    this.log(`[${this.host}] downloading media: ${tasks.length}`)
    let done = 0
    await this.mapLimit(tasks, this.opts.concurrency, async (task) => {
      done++
      try {
        const stat = await fs.stat(task.filePath).catch(() => null)
        if (stat && stat.size > 0) {
          this.stats.mediaSkipped++
          this.stats.mediaBytes += stat.size
          return
        }
        const { bytes, contentType } = await this.http.downloadTo(task.url, task.filePath, imageOnly)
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

  private recordFailure(kind: string, id: string | number, error: unknown): void {
    if (error instanceof FirecrawlAccountError)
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
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      for (;;) {
        const index = cursor++
        if (index >= items.length)
          return
        await fn(items[index], index)
      }
    })
    await Promise.all(workers)
  }
}

export async function crawlSites(sites: string[], options: CrawlOptions): Promise<SiteReport[]> {
  const reports: SiteReport[] = []
  for (const site of sites) {
    const crawler = new SiteCrawler(site, options)
    reports.push(await crawler.run())
  }
  await fs.mkdir(options.outDir, { recursive: true })
  await fs.writeFile(path.join(options.outDir, 'summary.json'), `${JSON.stringify({
    finishedAt: new Date().toISOString(),
    sites: reports,
  }, null, 2)}\n`)
  return reports
}

export async function mergePostImages(sites: string[], options: CrawlOptions): Promise<void> {
  const posts: PostImageRecord[] = []
  for (const site of new Set(sites)) {
    const crawler = new SiteCrawler(site, options)
    for (const post of await crawler.runPostImages())
      posts.push(post)
  }
  posts.sort((a, b) => b.createTime.localeCompare(a.createTime) || a.site.localeCompare(b.site) || a.id - b.id)

  await fs.mkdir(options.outDir, { recursive: true })
  const output = path.join(options.outDir, 'posts-merged.jsonl')
  const temporary = `${output}.${process.pid}.part`
  await fs.writeFile(temporary, posts.map(post => `${JSON.stringify(post)}\n`).join(''))
  await fs.rename(temporary, output)
  options.log(`merged ${posts.length} posts -> ${output}`)
}
