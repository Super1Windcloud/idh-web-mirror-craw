import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { networkErrorMessage } from '../shared/network-error.ts'

export interface RequestOptions {
  concurrency: number
  minIntervalMs: number
  timeoutMs: number
  retries: number
}

export type RequestGroup = 'mainList' | 'topicDirectory' | 'topicPosts' | 'postDetail' | 'media' | 'otherApi'

export interface RequestMetrics {
  operations: number
  attempts: number
  retries: number
  operationMs: number
  rateLimitWaitMs: number
  retryBackoffMs: number
  statusCodes: Record<number, number>
}

function apiGroup(apiPath: string): RequestGroup {
  switch (apiPath) {
    case 'post/lastPostNew': return 'mainList'
    case 'topic/list':
    case 'topic/hot':
    case 'topic/classList': return 'topicDirectory'
    case 'post/getListByTopicId': return 'topicPosts'
    case 'post/detail': return 'postDetail'
    default: return 'otherApi'
  }
}

export class SiteAuthError extends Error {}

const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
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

export class NativeCrawler {
  readonly origin: string
  private readonly sem: Semaphore
  protected readonly opts: RequestOptions
  private readonly siteToken?: string
  private readonly metrics = new Map<RequestGroup, RequestMetrics>()
  private nextSlot = 0

  constructor(origin: string, opts: RequestOptions, siteToken?: string) {
    if (siteToken && !/^[\x21-\x7e]+$/.test(siteToken))
      throw new SiteAuthError(`Invalid site token for ${origin}`)
    this.origin = origin
    this.opts = opts
    this.siteToken = siteToken
    this.sem = new Semaphore(opts.concurrency)
  }

  requestMetrics(): Partial<Record<RequestGroup, RequestMetrics>> {
    return Object.fromEntries(this.metrics)
  }

  private async measureRequest<T>(group: RequestGroup, request: (metrics: RequestMetrics) => Promise<T>): Promise<T> {
    let metrics = this.metrics.get(group)
    if (!metrics) {
      metrics = { operations: 0, attempts: 0, retries: 0, operationMs: 0, rateLimitWaitMs: 0, retryBackoffMs: 0, statusCodes: {} }
      this.metrics.set(group, metrics)
    }
    metrics.operations++
    const started = performance.now()
    try {
      return await request(metrics)
    }
    catch (error) {
      if (error instanceof Error && error.cause)
        throw new Error(networkErrorMessage(error, this.siteToken))
      throw error
    }
    finally {
      metrics.operationMs += performance.now() - started
    }
  }

  private async waitTurn(metrics: RequestMetrics): Promise<void> {
    const now = Date.now()
    const start = Math.max(now, this.nextSlot)
    this.nextSlot = start + this.opts.minIntervalMs
    if (start > now) {
      const started = performance.now()
      await sleep(start - now)
      metrics.rateLimitWaitMs += performance.now() - started
    }
  }

  protected async fetchWithRetry(url: string, metrics: RequestMetrics, init: RequestInit = {}, extraRetryStatus = 403): Promise<Response> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.opts.retries; attempt++) {
      if (attempt > 0) {
        const started = performance.now()
        await sleep(800 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250))
        metrics.retryBackoffMs += performance.now() - started
      }

      await this.sem.acquire()
      try {
        await this.waitTurn(metrics)
        metrics.attempts++
        if (attempt > 0)
          metrics.retries++
        const res = await fetch(url, {
          ...init,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
          headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            ...init.headers,
          },
        })
        metrics.statusCodes[res.status] = (metrics.statusCodes[res.status] ?? 0) + 1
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
        this.sem.release()
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  async getJson<T = any>(apiPath: string, query?: Record<string, string | number>): Promise<T> {
    const url = new URL(`/api/app/${apiPath}`, this.origin)
    for (const [key, value] of Object.entries(query ?? {}))
      url.searchParams.set(key, String(value))
    return this.measureRequest(apiGroup(apiPath), async metrics => this.parseJson<T>(await this.getJsonText(url, metrics), url))
  }

  protected async getJsonText(url: URL, metrics: RequestMetrics): Promise<string> {
    const res = await this.fetchApi(url, metrics, {
      headers: { Accept: 'application/json' },
    })
    return res.text()
  }

  async postJson<T = any>(apiPath: string, body: Record<string, unknown> = {}): Promise<T> {
    const url = new URL(`/api/app/${apiPath}`, this.origin)
    return this.measureRequest(apiGroup(apiPath), async metrics => {
      const res = await this.fetchApi(url, metrics, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return this.parseJson<T>(await res.text(), url)
    })
  }

  private async fetchApi(url: URL, metrics: RequestMetrics, init: RequestInit): Promise<Response> {
    if (!this.siteToken || url.origin !== new URL(this.origin).origin)
      return this.fetchWithRetry(url.toString(), metrics, init)

    const res = await this.fetchWithRetry(url.toString(), metrics, {
      ...init,
      redirect: 'error',
      headers: { ...init.headers, token: this.siteToken },
    })
    if (res.status === 401) {
      await res.body?.cancel()
      throw new SiteAuthError(`Site token rejected by ${url.hostname} (HTTP 401)`)
    }
    return res
  }

  private parseJson<T>(text: string, url: URL): T {
    let data: T & { code?: number; msg?: string }
    try {
      data = JSON.parse(text) as T & { code?: number; msg?: string }
    }
    catch {
      const preview = this.siteToken ? '' : `: ${text.slice(0, 120)}`
      throw new Error(`Invalid JSON from ${url.pathname}${preview}`)
    }
    const code = String(data?.code)
    if (this.siteToken && (code === '401' || code === '420'))
      throw new SiteAuthError(`Site token rejected by ${url.hostname} (API code ${code})`)
    if (data && typeof data === 'object' && data.code === 500) {
      const message = String(data.msg ?? 'code 500')
      throw new Error(`API error: ${this.siteToken ? message.replaceAll(this.siteToken, '[redacted]') : message}`)
    }
    return data
  }

  async downloadTo(url: string, filePath: string, imageOnly = false, noClobber = false): Promise<{ bytes: number; contentType: string }> {
    return this.measureRequest('media', metrics => this.download(url, filePath, imageOnly, noClobber, metrics))
  }

  private async download(url: string, filePath: string, imageOnly: boolean, noClobber: boolean, metrics: RequestMetrics): Promise<{ bytes: number; contentType: string }> {
    const res = await this.fetchWithRetry(url, metrics, { headers: { Accept: '*/*' } })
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
    const tmpPath = `${filePath}.${randomUUID()}.part`
    const handle = await fs.open(tmpPath, 'w')
    let bytes = 0
    try {
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          await handle.writeFile(chunk)
          bytes += chunk.byteLength
        }
      }
      finally {
        await handle.close()
      }
    }
    catch (error) {
      await fs.rm(tmpPath, { force: true })
      throw error
    }
    if (bytes === 0) {
      await fs.rm(tmpPath, { force: true })
      throw new Error('Empty body')
    }
    if (noClobber) {
      const existing = await fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT')
          return null
        throw error
      })
      if (existing) {
        await fs.rm(tmpPath, { force: true })
        throw new Error(`Refusing to overwrite ${filePath}`)
      }
    }
    await fs.rename(tmpPath, filePath)
    return { bytes, contentType }
  }
}
