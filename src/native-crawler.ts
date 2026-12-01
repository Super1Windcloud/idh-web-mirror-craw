import fs from 'node:fs/promises'
import path from 'node:path'

export interface RequestOptions {
  concurrency: number
  minIntervalMs: number
  timeoutMs: number
  retries: number
}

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
  private nextSlot = 0

  constructor(origin: string, opts: RequestOptions) {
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

  protected async fetchWithRetry(url: string, init: RequestInit = {}, extraRetryStatus = 403): Promise<Response> {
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
    return this.parseJson<T>(await this.getJsonText(url), url)
  }

  protected async getJsonText(url: URL): Promise<string> {
    const res = await this.fetchWithRetry(url.toString(), {
      headers: { Accept: 'application/json' },
    })
    return res.text()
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
