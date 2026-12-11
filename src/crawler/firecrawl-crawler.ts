import { NativeCrawler, type RequestMetrics, type RequestOptions } from './native-crawler.ts'

const FIRECRAWL_SCRAPE_URL = 'https://api.firecrawl.dev/v2/scrape'

interface FirecrawlScrapeResponse {
  success?: boolean
  data?: {
    rawBase64?: string
    metadata?: { statusCode?: number }
  }
}

export class FirecrawlAccountError extends Error {}

export class FirecrawlCrawler extends NativeCrawler {
  private readonly apiKey: string

  constructor(origin: string, opts: RequestOptions, apiKey: string) {
    super(origin, opts)
    this.apiKey = apiKey
  }

  protected override async getJsonText(url: URL, metrics: RequestMetrics): Promise<string> {
    const res = await this.fetchWithRetry(FIRECRAWL_SCRAPE_URL, metrics, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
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
}
