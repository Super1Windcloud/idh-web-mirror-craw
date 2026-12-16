import { existsSync } from 'node:fs'
import process from 'node:process'
import { crawlPostArchive } from './archive/archive.ts'
import { crawlAndPublish } from './incremental/incremental-run.ts'
import { assertTokensUsable } from './auth/check-tokens.ts'
import { crawlSites, DEFAULT_OPTIONS, type CrawlOptions, mergePostImages } from './crawler/crawler.ts'
import { archiveRootFor, crawlDestination, pinArchiveRoot } from './incremental/incremental.ts'
import { configuredSiteTokens, siteAuthEntries } from './auth/login.ts'

interface CliArgs {
  sites: string[]
  outDir?: string
  options: Omit<CrawlOptions, 'outDir' | 'log'>
  firecrawl: boolean
  postsOnly: boolean
  archive: boolean
  incremental: boolean
  help: boolean
}

function loadEnvFile(): void {
  if (!existsSync('.env'))
    return
  try {
    process.loadEnvFile('.env')
  }
  catch {
    // ignore malformed .env, fall back to process env / CLI args
  }
}

function envSites(): string[] {
  return (process.env.CRAWL_SITES ?? '')
    .split(',')
    .map(site => site.trim())
    .filter(Boolean)
}

function defaultOutDir(args: CliArgs): string {
  if (args.firecrawl) return 'data-firecrawl'
  if (args.archive || args.incremental) return 'data'
  return process.env.CRAWL_OUT_DIR?.trim() || 'data'
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    sites: envSites(),
    options: { ...DEFAULT_OPTIONS },
    firecrawl: false,
    postsOnly: false,
    archive: false,
    incremental: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined)
        throw new Error(`missing value for ${arg}`)
      return value
    }
    switch (arg) {
      case '--sites':
        args.sites = next().split(',').map(s => s.trim()).filter(Boolean)
        break
      case '--out':
        args.outDir = next()
        break
      case '--firecrawl':
        args.firecrawl = true
        break
      case '--posts-only':
        args.postsOnly = true
        break
      case '--archive':
        args.archive = true
        break
      case '--incremental':
        args.incremental = true
        args.options.incremental = true
        break
      case '--parallel-sites':
        args.options.parallelSites = true
        break
      case '--refresh-topic-baseline':
        args.options.refreshTopicBaseline = true
        args.options.adaptiveTopicPages = true
        break
      case '--adaptive-topic-pages':
        args.options.adaptiveTopicPages = true
        break
      case '--concurrency':
        args.options.concurrency = Number(next())
        break
      case '--interval':
        args.options.minIntervalMs = Number(next())
        break
      case '--timeout':
        args.options.timeoutMs = Number(next())
        break
      case '--retries':
        args.options.retries = Number(next())
        break
      case '--max-posts':
        args.options.maxPosts = Number(next())
        break
      case '--max-comment-pages':
        next() // Accept the obsolete option in existing command lines.
        break
      case '--max-list-pages':
        args.options.maxListPages = Number(next())
        break
      case '--refresh':
        args.options.refresh = true
        break
      case '--no-media':
        args.options.downloadMedia = false
        break
      case '--no-video':
        // Kept for older scripts. Only post images are downloaded.
        break
      case '-h':
      case '--help':
        args.help = true
        break
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }
  return args
}

function showHelp(args: CliArgs): void {
  const command = args.incremental ? 'crawl:incremental' : args.archive ? 'archive' : 'crawl'
  const { base, managed } = crawlDestination(args.outDir ?? defaultOutDir(args))
  console.log(`Usage: npm run ${command} -- [options]

Options:
  --sites <a.com,b.com>     sites to crawl (default: CRAWL_SITES from .env)
  --out <dir>               output base (site data: ${managed || args.incremental || args.archive ? archiveRootFor(base) : base})
  --concurrency <n>         parallel requests per site (default: ${DEFAULT_OPTIONS.concurrency})
  --interval <ms>           minimum delay between requests (default: ${DEFAULT_OPTIONS.minIntervalMs})
  --timeout <ms>            request timeout (default: ${DEFAULT_OPTIONS.timeoutMs})
  --retries <n>             retries per request (default: ${DEFAULT_OPTIONS.retries})
  --max-posts <n>           limit posts per site (0 = all)
  --max-list-pages <n>      list pages per feed (default: 4000)
  --refresh                 ignore API caches (list caches only in posts and archive modes)
  --incremental             add missing posts; same id with changed fields is archived as a new post
  --parallel-sites          crawl up to two sites at a time in incremental mode
  --adaptive-topic-pages    alternate full scans with topic prefixes when coverage is confirmed
  --posts-only              merge public posts and their images
  --firecrawl               fetch public GET requests via Firecrawl (requires FIRECRAWL_API_KEY)
  --archive                 crawl public post images and build a deduplicated offline HTML page
  --no-media                skip media downloads
  --refresh-topic-baseline  scan all topic pages and record coverage for the next run
  -h, --help                show this help
`)
}

async function main(): Promise<void> {
  loadEnvFile()
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    showHelp(args)
    return
  }

  if (args.sites.length === 0)
    throw new Error('No sites configured: set CRAWL_SITES in .env or pass --sites')
  if (args.incremental && (args.archive || args.postsOnly || args.firecrawl))
    throw new Error('--incremental only runs crawl and cannot rewrite merged posts, the archive, or use Firecrawl')
  if (args.incremental && args.options.refresh)
    throw new Error('--incremental cannot be combined with --refresh')
  if (args.options.parallelSites && !args.incremental)
    throw new Error('--parallel-sites requires --incremental')
  if (args.options.adaptiveTopicPages && !args.incremental)
    throw new Error('--adaptive-topic-pages requires --incremental')

  if (args.firecrawl) {
    const apiKey = process.env.FIRECRAWL_API_KEY?.trim() || process.env.API_KEY?.trim()
    if (!apiKey)
      throw new Error('Set FIRECRAWL_API_KEY or API_KEY in .env to use Firecrawl')
    args.options.firecrawlApiKey = apiKey
  }

  const { base, managed } = crawlDestination(args.outDir ?? defaultOutDir(args))
  if (args.firecrawl && managed)
    throw new Error('Firecrawl 请使用独立输出目录，例如 --out data-firecrawl')
  const options: CrawlOptions = {
    ...args.options,
    outDir: base,
    siteAuthTokens: args.firecrawl ? undefined : configuredSiteTokens(),
    log: msg => console.log(msg),
  }
  const preflight = async () => {
    const requested = new Set(args.sites.map(site => site.toLowerCase()))
    await assertTokensUsable(siteAuthEntries().filter(entry => requested.has(entry.site.toLowerCase())))
  }
  if (args.archive || (args.postsOnly && managed)) {
    await crawlPostArchive(args.sites, { ...options, archiveRoot: await pinArchiveRoot(base) }, args.archive ? 'archive' : 'posts-only')
    return
  }
  if (args.postsOnly) {
    await mergePostImages(args.sites, options)
    return
  }
  const reports = args.incremental || managed
    ? await crawlAndPublish(args.sites, options, args.incremental ? preflight : undefined)
    : await crawlSites(args.sites, options)

  console.log('\n=== summary ===')
  for (const report of reports) {
    console.log(
      `${report.site}: fetched=${report.fetchedThisRun} changedVersions=${report.newVersions} localPosts=${report.posts} listed=${report.postIds} postsFailed=${report.postsFailed} failures=${report.failures.length} `
      + `media=${report.media.downloaded} skipped=${report.media.skipped} failed=${report.media.failed} `
      + `downloaded=${(report.media.downloadedBytes / 1024 / 1024).toFixed(1)}MiB cached=${(report.media.skippedBytes / 1024 / 1024).toFixed(1)}MiB`,
    )
  }
  if (reports.some(report => report.postsFailed || report.failures.some(failure => failure.kind !== 'media'))) {
    console.error('抓取不完整，请检查运行报告中的 failures')
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
