import { writeAtomic } from '../shared/atomic-file.ts'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { archiveBuilderStamp } from './archive-builder-stamp.ts'
import { archiveInputRevision, fileStamp, publicationStamp } from './publication-stamp.ts'
import { withArchiveLock } from './archive-lock.ts'
import { comparePostImages, type CrawlOptions, type PostImageRecord, mediaRelativePath, postTags, SiteCrawler } from '../crawler/crawler.ts'
import { crawlWorkDir, installSiteFiles } from '../crawler/staged-files.ts'
import { readDeletedPosts, recordDeletedPosts, type DeletedPost } from '../posts/deleted-posts.ts'
import { pruneDeletedPostRows } from '../posts/deleted-content-key.ts'
import { archiveRootFor } from '../incremental/incremental.ts'
import { groupIndexes, orderByPreferredSite } from './content-similarity.ts'
import { contentKey, DETAIL_NAME, groupMatchSignature, savedPostResult } from '../posts/post-list-change.ts'
import { hasSiteLogin, loginSites } from '../auth/login.ts'
import { SiteAuthError } from '../crawler/native-crawler.ts'

interface ArchivePost extends Omit<PostImageRecord, 'contentKey'> {
  sources: Array<Pick<PostImageRecord, 'site' | 'id' | 'contentKey'>>
  places?: string[]
  video?: boolean
}

type ArchiveInput = PostImageRecord & Partial<Pick<ArchivePost, 'sources' | 'places' | 'video'>>

const POST_DATA_SLOT = '<!-- ARCHIVE_POSTS -->'
export const PENDING_ARCHIVE_INDEX = '.incremental-index.pending'

async function crawlSite(site: string, options: CrawlOptions): Promise<PostImageRecord[]> {
  const host = site.toLowerCase()
  const tokens = new Map(options.siteAuthTokens)
  const canLogin = !options.firecrawlApiKey && hasSiteLogin(host)
  let renewed = false
  const renew = async () => {
    for (const [loginSite, token] of await loginSites([host]))
      tokens.set(loginSite, token)
    renewed = true
  }
  if (canLogin && !tokens.get(host))
    await renew()

  const crawl = () => new SiteCrawler(site, { ...options, siteAuthTokens: tokens }).runPostImages()
  try {
    return await crawl()
  }
  catch (error) {
    if (!(error instanceof SiteAuthError) || !canLogin || renewed)
      throw error
    await renew()
    return crawl()
  }
}

async function buildArchivePosts(posts: ArchiveInput[], outDir: string): Promise<ArchivePost[]> {
  const detailReads = new Map<string, ReturnType<typeof readDetailResult>>()
  const readDetail = (file: string) => {
    let result = detailReads.get(file)
    if (!result) {
      result = readDetailResult(file)
      detailReads.set(file, result)
    }
    return result
  }
  const metadata = new Map(await Promise.all(posts.map(async post => {
    const result = await versionResult(outDir, post, readDetail)
    return [post, {
      signature: result ? groupMatchSignature(result) : `missing\0${post.site}\0${post.id}`,
      sourceKey: post.contentKey ?? (result ? contentKey(result) : undefined),
      ...archiveFields(post, result),
    }] as const
  })))
  detailReads.clear()
  const signatures = posts.map(post => metadata.get(post)!.signature)
  const groups = groupIndexes(posts.map(post => post.content), undefined, signatures).map(indexes => orderByPreferredSite(indexes.map(index => posts[index]!), comparePostImages))

  const hashes = new Map<string, string>()
  const deduplicated: ArchivePost[] = []
  for (const group of groups) {
    const [primary] = group
    const imagesByUrl = new Map<string, PostImageRecord['images'][number]>()
    for (const post of group) {
      for (const image of post.images) {
        const previous = imagesByUrl.get(image.url)
        if (!previous || (!previous.path && image.path))
          imagesByUrl.set(image.url, image)
      }
    }

    const images: PostImageRecord['images'] = []
    const seen = new Set<string>()
    for (const image of imagesByUrl.values()) {
      if (!image.path) {
        images.push(image)
        continue
      }

      const file = path.resolve(outDir, image.path)
      const relative = path.relative(outDir, file)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw new Error(`Invalid archive image path: ${image.path}`)
      let key = file
      if (group.length > 1) {
        let hash = hashes.get(file)
        if (!hash) {
          try {
            hash = createHash('sha256').update(await fs.readFile(file)).digest('hex')
          }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
              throw error
            hash = `missing\0${file}`
          }
          hashes.set(file, hash)
        }
        key = hash
      }
      if (!seen.has(key)) {
        seen.add(key)
        images.push({ ...image, path: relative.split(path.sep).map(encodedPathSegment).join('/') })
      }
    }
    const tags: string[] = []
    const places: string[] = []
    const seenTags = new Set<string>()
    const seenPlaces = new Set<string>()
    let video = false
    for (const post of group) {
      const fields = metadata.get(post)!
      if (fields.video || post.video)
        video = true
      for (const tag of fields.tags) {
        if (seenTags.has(tag))
          continue
        seenTags.add(tag)
        tags.push(tag)
      }
      for (const place of [...fields.places, ...(post.places ?? [])]) {
        if (seenPlaces.has(place))
          continue
        seenPlaces.add(place)
        places.push(place)
      }
    }
    const sources: ArchivePost['sources'] = []
    const seenSources = new Set<string>()
    for (const post of group) {
      const key = metadata.get(post)!.sourceKey
      const listed = post.sources?.length
        ? post.sources
        : [key ? { site: post.site, id: post.id, contentKey: key } : { site: post.site, id: post.id }]
      for (const source of listed) {
        const identity = source.contentKey ? `${source.site}#${source.id}#${source.contentKey}` : `${source.site}#${source.id}`
        if (seenSources.has(identity))
          continue
        seenSources.add(identity)
        sources.push(source.contentKey ? { site: source.site, id: source.id, contentKey: source.contentKey } : { site: source.site, id: source.id })
      }
    }
    const rest = { ...primary }
    delete rest.contentKey
    deduplicated.push({ ...rest, images, tags, ...(places.length ? { places } : {}), ...(video ? { video: true } : {}), sources })
  }
  return deduplicated
}

function encodedPathSegment(segment: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(segment))
  }
  catch {
    return encodeURIComponent(segment)
  }
}

function detailHasVideo(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => typeof item === 'string' && item.trim() !== '')
}

async function sourceContentKey(outDir: string, post: Pick<PostImageRecord, 'site' | 'id'>): Promise<string | undefined> {
  const result = await readDetailResult(path.join(outDir, post.site, 'api', 'posts', `post_${post.id}.json`))
  return result ? contentKey(result) : undefined
}

async function readDetailResult(file: string): Promise<Record<string, unknown> | null> {
  try {
    return savedPostResult(JSON.parse(await fs.readFile(file, 'utf8')))
  }
  catch {
    return null
  }
}

async function versionResult(outDir: string, post: PostImageRecord, readDetail: typeof readDetailResult): Promise<Record<string, unknown> | null> {
  const dir = path.join(outDir, post.site, 'api', 'posts')
  const names = post.contentKey
    ? [`post_${post.id}_${post.contentKey}.json`, `post_${post.id}.json`]
    : [`post_${post.id}.json`]
  for (const name of names) {
    const result = await readDetail(path.join(dir, name))
    if (!result)
      continue
    if (post.contentKey && contentKey(result) !== post.contentKey)
      continue
    return result
  }
  return null
}

function archiveFields(post: PostImageRecord, result: Record<string, unknown> | null): { tags: string[], places: string[], video: boolean } {
  const stored = (post.tags ?? []).map(tag => tag.trim()).filter(Boolean)
  if (!result)
    return { tags: stored, places: [], video: false }
  const topic = result.topicInfo
  const topicName = topic && typeof topic === 'object' && typeof (topic as { topicName?: unknown }).topicName === 'string'
    ? (topic as { topicName: string }).topicName.trim()
    : ''
  return { tags: stored.length ? stored : postTags(result), places: topicName ? [topicName] : [], video: detailHasVideo(result.video) }
}

async function readPreviousMerged(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw error
  }
}

async function commitArchivePair(outDir: string, html: string, posts: readonly unknown[], previousMerged: string | null, pendingIndex?: string): Promise<void> {
  const mergedPath = path.join(outDir, 'posts-merged.jsonl')
  const htmlPath = path.join(outDir, 'index.html')
  const mergedBody = posts.length ? `${posts.map(post => JSON.stringify(post)).join('\n')}\n` : ''
  if (pendingIndex) await fs.writeFile(pendingIndex, html)
  await writeAtomic(mergedPath, mergedBody)
  try {
    if (pendingIndex) await fs.rename(pendingIndex, htmlPath)
    else await writeAtomic(htmlPath, html)
  }
  catch (error) {
    if (previousMerged !== null)
      await writeAtomic(mergedPath, previousMerged).catch(() => {})
    else
      await fs.rm(mergedPath, { force: true })
    throw error
  }
}

async function archivePageMatches(archiveRoot: string, mergedText: string): Promise<boolean> {
  let html: string
  try {
    html = await fs.readFile(path.join(archiveRoot, 'index.html'), 'utf8')
  }
  catch {
    return false
  }
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  const [prefix, suffix] = template.split(POST_DATA_SLOT)
  if (!suffix || !html.startsWith(prefix) || !html.endsWith(suffix)) return false
  const marker = 'id="post-data">'
  const open = html.indexOf(marker)
  const close = open < 0 ? -1 : html.indexOf('</script>', open)
  if (open < 0 || close < 0)
    return false
  try {
    const embedded = JSON.parse(html.slice(open + marker.length, close)) as unknown
    const rows: unknown[] = []
    for (const line of mergedText.split(/\r?\n/)) {
      if (line.trim())
        rows.push(JSON.parse(line) as unknown)
    }
    return JSON.stringify(embedded) === JSON.stringify(rows)
  }
  catch {
    return false
  }
}

async function writeArchiveFiles(posts: PostImageRecord[], outDir: string, log: (message: string) => void, pendingIndex?: string): Promise<void> {
  archiveBuilderStamp.assertCurrent()
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  const sorted = [...posts].sort(comparePostImages)
  const archivePosts = await buildArchivePosts(sorted, outDir)
  const data = JSON.stringify(archivePosts).replaceAll('<', '\\u003c')
  const html = template.replace(POST_DATA_SLOT, () => data)
  const mergedPath = path.join(outDir, 'posts-merged.jsonl')
  await commitArchivePair(outDir, html, archivePosts, await readPreviousMerged(mergedPath), pendingIndex)
  log(`archive ${sorted.length} posts -> ${archivePosts.length} content groups -> ${path.join(outDir, 'index.html')}`)
}

export async function rebuildArchiveIndex(outDir: string): Promise<number> {
  archiveBuilderStamp.assertCurrent()
  const root = path.resolve(outDir)
  return withArchiveLock(root, async () => {
    await recoverArchiveDeletion(root)
    return rebuildIndexUnlocked(root)
  })
}

async function rebuildIndexUnlocked(root: string): Promise<number> {
  const merged = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
  const posts: ArchiveInput[] = []
  for (const line of merged.split(/\r?\n/)) {
    if (!line.trim())
      continue
    posts.push(JSON.parse(line) as ArchiveInput)
  }
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  posts.sort(comparePostImages)
  const archivePosts = await buildArchivePosts(posts, root)
  const data = JSON.stringify(archivePosts).replaceAll('<', '\\u003c')
  await commitArchivePair(root, template.replace(POST_DATA_SLOT, () => data), archivePosts, merged)
  return archivePosts.length
}

export async function crawlPostArchive(sites: string[], options: CrawlOptions): Promise<void> {
  if (options.incremental)
    throw new Error('incremental crawl cannot rewrite the archive')
  const selected = [...new Set(sites)]
  for (const site of selected) {
    if (!site || site === '.' || site === '..' || path.basename(site) !== site)
      throw new Error('Invalid archive site')
  }
  const root = path.resolve(options.outDir)
  const cacheRoot = path.resolve(options.archiveRoot ?? root)
  const tombstoneRoot = options.archiveRoot ? cacheRoot : path.join(root, 'authenticated')
  const work = crawlWorkDir(root)
  const inputRevision = async () => JSON.stringify(await Promise.all([
    archiveInputRevision(root, root, tombstoneRoot), fileStamp(path.join(root, 'index.html')),
  ]))

  await withArchiveLock(work, async () => {
    for (const entry of await fs.readdir(work, { withFileTypes: true })) {
      if (entry.isDirectory() && /^full-[a-zA-Z0-9]{6}$/.test(entry.name))
        await fs.rm(path.join(work, entry.name), { recursive: true, force: true })
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = await withArchiveLock(root, async () => {
        await recoverArchiveDeletion(root)
        return inputRevision()
      })
      const stageDir = await fs.mkdtemp(path.join(work, 'full-'))
      try {
        const posts: PostImageRecord[] = []
        let failure: { error: unknown } | undefined
        try {
          const stagedOptions = { ...options, outDir: root, stageDir }
          for (const site of selected) {
            for (const post of await crawlSite(site, stagedOptions))
              posts.push(post)
          }
        }
        catch (error) { failure = { error } }

        const published = await withArchiveLock(root, async () => {
          await recoverArchiveDeletion(root)
          if (await inputRevision() !== revision) return false
          // Preserve the completed caches of a failed crawl so the next invocation can resume.
          for (const site of selected) {
            const staged = path.join(stageDir, site)
            if (await fileStamp(staged) !== '-')
              await installSiteFiles(staged, path.join(cacheRoot, site), 'archive')
          }
          if (failure) throw failure.error
          await writeArchiveFiles(posts, root, options.log)
          return true
        })
        if (published) return
        if (failure) throw failure.error
      }
      finally { await fs.rm(stageDir, { recursive: true, force: true }) }
      if (attempt === 0)
        options.log('全量抓取期间归档已变化，按当前归档重新抓取')
    }
    throw new Error('归档连续变化，未发布过期的全量抓取结果')
  })
}

interface StoredPost {
  id?: number
  title?: unknown
  content?: unknown
  createTime?: unknown
  media?: unknown
  status?: unknown
  isPrivate?: unknown
  name?: unknown
  age?: unknown
  household?: unknown
  service?: unknown
  phone?: unknown
  discussName?: unknown
  topicInfo?: { topicName?: unknown }
}

function isPublicPost(post: StoredPost): boolean {
  if (post.status != null && String(post.status) !== '0')
    return false
  if (post.isPrivate != null && String(post.isPrivate) !== '0')
    return false
  return true
}

function mediaLocation(archiveRoot: string, host: string, raw: string): { url: string; absolute: string; relative: string } | null {
  let url: URL
  try {
    url = new URL(raw, `https://${host}/`)
  }
  catch {
    return null
  }
  if (!/^https?:$/.test(url.protocol))
    return null
  const absolute = path.join(archiveRoot, host, 'media', mediaRelativePath(url, host))
  return {
    url: url.toString(),
    absolute,
    relative: path.relative(archiveRoot, absolute).split(path.sep).join('/'),
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file)
    return stat.isFile() && stat.size > 0
  }
  catch {
    return false
  }
}

async function copyIfAbsent(from: string, to: string): Promise<void> {
  if (path.resolve(from) === path.resolve(to))
    return
  if (await fileExists(to) || !(await fileExists(from)))
    return
  await fs.mkdir(path.dirname(to), { recursive: true })
  try {
    await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
      throw error
  }
}

async function readStoredPost(file: string): Promise<StoredPost | null> {
  let parsed: { result?: StoredPost } & StoredPost
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { result?: StoredPost } & StoredPost
  }
  catch {
    return null
  }
  const post = parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed
  return typeof post.id === 'number' ? post : null
}

function hostRoots(outDir: string, archiveRoot: string, host: string): string[] {
  const roots = [path.join(archiveRoot, host)]
  const outside = path.join(path.resolve(outDir), host)
  if (path.resolve(outside) !== path.resolve(roots[0]))
    roots.push(outside)
  return roots
}

interface StoredVersion {
  post: StoredPost
  contentKey: string
  original: boolean
  file: string
}

async function loadSiteVersions(outDir: string, archiveRoot: string, host: string): Promise<StoredVersion[]> {
  const versions: StoredVersion[] = []
  const seen = new Set<string>()
  const originalDetailIds = new Set<number>()
  for (const root of hostRoots(outDir, archiveRoot, host)) {
    const detailDir = path.join(root, 'api', 'posts')
    let names: string[] = []
    try {
      names = await fs.readdir(detailDir)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
    for (const name of names) {
      const match = DETAIL_NAME.exec(name)
      if (!match)
        continue
      const file = path.join(detailDir, name)
      const post = await readStoredPost(file)
      if (!post || post.id !== Number(match[1]))
        continue
      const key = contentKey(post)
      if (match[2] && match[2] !== key)
        continue
      const identity = `${post.id}#${key}`
      if (seen.has(identity))
        continue
      seen.add(identity)
      if (!match[2]) originalDetailIds.add(post.id)
      versions.push({ post, contentKey: key, original: !match[2], file })
    }
    let text = ''
    try {
      text = await fs.readFile(path.join(root, 'posts.jsonl'), 'utf8')
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim())
        continue
      try {
        const post = JSON.parse(line) as StoredPost
        if (typeof post.id !== 'number' || originalDetailIds.has(post.id))
          continue
        const key = contentKey(post)
        const identity = `${post.id}#${key}`
        if (seen.has(identity))
          continue
        seen.add(identity)
        versions.push({ post, contentKey: key, original: true, file: path.join(root, 'posts.jsonl') })
      }
      catch {
        // ignore a truncated trailing line
      }
    }
  }
  return versions
}

function normalizeMedia(value: unknown): string | null {
  if (typeof value !== 'string')
    return null
  let result = value.trim()
  if (result.startsWith('['))
    result = result.slice(1)
  if (result.endsWith(']'))
    result = result.slice(0, -1)
  result = result.trim().replace(/^"|"$/g, '').replace(/\\\//g, '/').trim()
  return result && result !== '[' && result !== ']' ? result : null
}

async function postRecord(archiveRoot: string, outDir: string, host: string, post: StoredPost): Promise<PostImageRecord | null> {
  if (typeof post.id !== 'number' || !isPublicPost(post))
    return null
  const images: PostImageRecord['images'] = []
  const media = Array.isArray(post.media) ? post.media : []
  for (const value of media) {
    const raw = normalizeMedia(value)
    if (!raw)
      continue
    const located = mediaLocation(archiveRoot, host, raw)
    if (!located) {
      images.push({ url: raw, path: null })
      continue
    }
    const outside = path.join(path.resolve(outDir), host, 'media', path.relative(path.join(archiveRoot, host, 'media'), located.absolute))
    await copyIfAbsent(outside, located.absolute)
    images.push({ url: located.url, path: await fileExists(located.absolute) ? located.relative : null })
  }
  const title = typeof post.title === 'string' ? post.title : ''
  const content = typeof post.content === 'string' ? post.content : ''
  if (!title && !content && images.length === 0)
    return null
  return {
    site: host,
    id: post.id,
    createTime: typeof post.createTime === 'string' ? post.createTime : '',
    title,
    content,
    images,
    tags: postTags(post),
  }
}

function rowSources(post: ArchiveInput): Array<{ site: string, id: number, contentKey?: string }> {
  if (post.sources?.length) {
    return post.sources.map(source => ({
      site: source.site,
      id: source.id,
      ...(source.contentKey ? { contentKey: source.contentKey } : {}),
    }))
  }
  return [post.contentKey
    ? { site: post.site, id: post.id, contentKey: post.contentKey }
    : { site: post.site, id: post.id }]
}

function mergedIdentity(post: { site: string, id: number, contentKey?: string }): string {
  const base = `${post.site.toLowerCase()}#${post.id}`
  return post.contentKey ? `${base}#${post.contentKey}` : base
}

function mergedIdentities(post: ArchiveInput): string[] {
  const keys = new Set<string>()
  const sources = rowSources(post)
  let keyed = false
  for (const source of sources) {
    if (source.contentKey)
      keyed = true
    keys.add(mergedIdentity(source))
  }
  if (!keyed)
    keys.add(`${post.site.toLowerCase()}#${post.id}`)
  return [...keys]
}

function identityTombstoned(identity: { site: string, id: number, contentKey?: string }, records: readonly DeletedPost[]): boolean {
  const mine = records.filter(record => record.site.toLowerCase() === identity.site.toLowerCase() && record.id === identity.id)
  if (!identity.contentKey)
    return mine.some(record => !record.contentKey)
  return mine.some(record => record.contentKey === identity.contentKey)
}

function versionIsDeleted(version: StoredVersion, site: string, records: readonly DeletedPost[]): boolean {
  const mine = records.filter(record => record.site.toLowerCase() === site && record.id === version.post.id)
  if (mine.some(record => record.contentKey === version.contentKey))
    return true
  return version.original && mine.some(record => !record.contentKey)
}

export async function publishIncrementalArchive(sites: string[], options: CrawlOptions, { crawlIncomplete = false, runId, trackIndexRename = false }: { crawlIncomplete?: boolean; runId?: string; trackIndexRename?: boolean } = {}): Promise<'published' | 'unchanged' | 'incomplete'> {
  const archiveRoot = options.archiveRoot ?? archiveRootFor(options.outDir)
  await recoverArchiveDeletion(archiveRoot)
  const selected = [...new Set(sites.map(site => site.toLowerCase()))].sort()
  const cacheFile = path.join(archiveRoot, '.publication-state.json')
  const cachedText = await readPreviousMerged(cacheFile)
  let cached: { stamp: string; builder: string; missing: string[] } | undefined
  try {
    const parsed = JSON.parse(cachedText ?? 'null')
    if (parsed && typeof parsed.stamp === 'string' && Array.isArray(parsed.missing) && parsed.missing.every((file: unknown) => typeof file === 'string'))
      cached = parsed
  }
  catch { /* regenerate a damaged derived cache */ }
  archiveBuilderStamp.assertCurrent()
  if (cached?.builder === archiveBuilderStamp.loaded &&
      cached.stamp === await publicationStamp(options.outDir, archiveRoot, selected, cached.missing))
    return 'unchanged'
  const missing = new Set<string>()
  const deleted = await readDeletedPosts(options.outDir, archiveRoot)
  const mergedPath = path.join(archiveRoot, 'posts-merged.jsonl')
  let mergedText = ''
  try {
    mergedText = await fs.readFile(mergedPath, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
  }
  const existing: ArchiveInput[] = []
  for (const line of mergedText.split(/\r?\n/)) {
    if (!line.trim())
      continue
    try {
      const post = JSON.parse(line) as ArchiveInput
      if (typeof post.site === 'string' && typeof post.id === 'number')
        existing.push(post)
    }
    catch {
      // ignore a truncated trailing line
    }
  }
  const kept: ArchiveInput[] = []
  const survivingSources = new Map<string, Set<string>>()
  let archiveChanged = false
  for (const post of existing) {
    const sources = rowSources(post)
    const live = sources.filter(source => !identityTombstoned(source, deleted))
    if (live.length === sources.length) {
      kept.push(post)
      continue
    }
    archiveChanged = true
    // A merged row contains contributions from every source. Rebuild affected
    // rows from surviving versions so deleted fields and images cannot leak back.
    for (const source of live) {
      const site = source.site.toLowerCase()
      const keys = survivingSources.get(site) ?? new Set<string>()
      keys.add(mergedIdentity(source))
      survivingSources.set(site, keys)
    }
  }
  const missingImages = new Map<string, ArchiveInput>()
  for (const post of kept) {
    if (post.images.some(image => !image.path)) {
      for (const identity of mergedIdentities(post))
        missingImages.set(identity, post)
    }
  }
  const present = new Set(kept.flatMap(mergedIdentities))
  const added: PostImageRecord[] = []
  const selectedSites = new Set(selected)
  for (const site of new Set([...selected, ...survivingSources.keys()])) {
    const survivors = survivingSources.get(site) ?? new Set<string>()
    for (const key of survivors) {
      if (present.has(key)) survivors.delete(key)
    }
    for (const version of await loadSiteVersions(options.outDir, archiveRoot, site)) {
      if (typeof version.post.id !== 'number')
        continue
      const versionKey = `${site}#${version.post.id}#${version.contentKey}`
      const legacyKey = `${site}#${version.post.id}`
      const exactSurvivor = survivors.delete(versionKey)
      const legacySurvivor = version.original && survivors.delete(legacyKey)
      if ((!selectedSites.has(site) && !exactSurvivor && !legacySurvivor) || versionIsDeleted(version, site, deleted))
        continue
      if (present.has(versionKey) || (version.original && present.has(legacyKey))) {
        const existing = missingImages.get(versionKey) ?? (version.original ? missingImages.get(legacyKey) : undefined)
        if (existing) {
          const recovered = await postRecord(archiveRoot, options.outDir, site, version.post)
          for (const image of recovered?.images ?? []) {
            const missing = existing.images.find(entry => !entry.path && entry.url === image.url)
            if (missing && image.path) {
              missing.path = image.path
              archiveChanged = true
            }
          }
        }
        continue
      }
      const record = await postRecord(archiveRoot, options.outDir, site, version.post)
      if (!record)
        continue
      const target = path.join(archiveRoot, site, 'api', 'posts', version.original
        ? `post_${record.id}.json`
        : `post_${record.id}_${version.contentKey}.json`)
      if (path.basename(version.file) !== 'posts.jsonl')
        await copyIfAbsent(version.file, target)
      present.add(versionKey)
      added.push({ ...record, contentKey: version.contentKey })
    }
    if (survivors.size)
      throw new Error(`缺少分组中未删除版本的源数据，已保留原索引：${[...survivors].join(', ')}`)
  }
  if (crawlIncomplete && added.length === 0 && kept.length === 0 && !archiveChanged)
    return 'incomplete'
  const posts = [...kept, ...added]
  const unchanged = added.length === 0 && !archiveChanged && (!cached || cached.builder === archiveBuilderStamp.loaded)
    && await archivePageMatches(archiveRoot, mergedText)
  if (!unchanged)
    await writeArchiveFiles(posts, archiveRoot, options.log, trackIndexRename ? path.join(archiveRoot, PENDING_ARCHIVE_INDEX) : undefined)
  for (const post of posts) {
    for (const image of post.images) {
      if (image.path) continue
      for (const site of new Set(rowSources(post).map(source => source.site))) {
        const location = mediaLocation(archiveRoot, site, image.url)
        if (location) {
          missing.add(location.absolute)
          missing.add(path.resolve(options.outDir, location.relative))
        }
      }
    }
  }
  const stamp = await publicationStamp(options.outDir, archiveRoot, selected, [...missing])
  const publication = unchanged ? 'unchanged' : 'published'
  const receipt = runId ? { runId, publication, finishedAt: new Date().toISOString() } : undefined
  await writeAtomic(cacheFile, JSON.stringify({ stamp, builder: archiveBuilderStamp.loaded, missing: [...missing], receipt }))
  return publication
}

export interface ArchiveSource {
  site: string
  id: number
  contentKey?: string
}

const SOURCE_SITE = /^[a-z0-9.-]+$/
const SOURCE_KEY = /^[0-9a-f]{16}$/

function assertInside(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(candidate)
  const relative = path.relative(resolvedRoot, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error('Refusing to touch a path outside the archive')
  return resolved
}

function sourceKey(source: ArchiveSource): string {
  return source.contentKey ? `${source.site}#${source.id}#${source.contentKey}` : `${source.site}#${source.id}`
}

function parseSources(sources: ArchiveSource[]): Map<string, ArchiveSource> {
  const unique = new Map<string, ArchiveSource>()
  for (const source of sources) {
    if (!source || typeof source.site !== 'string' || !SOURCE_SITE.test(source.site) || !Number.isInteger(source.id) || source.id < 0)
      throw new Error('Invalid archive source')
    if (source.contentKey !== undefined && (typeof source.contentKey !== 'string' || !SOURCE_KEY.test(source.contentKey)))
      throw new Error('Invalid archive source')
    unique.set(sourceKey(source), {
      site: source.site,
      id: source.id,
      ...(source.contentKey ? { contentKey: source.contentKey } : {}),
    })
  }
  return unique
}

async function matchedSources(root: string, post: ArchiveInput, requested: Map<string, ArchiveSource>): Promise<string[]> {
  const keys: string[] = []
  for (const identity of rowSources(post)) {
    const base = mergedIdentity({ site: identity.site, id: identity.id })
    if (requested.has(base)) keys.push(base)
    const contentKey = identity.contentKey ?? await sourceContentKey(root, { ...post, site: identity.site, id: identity.id })
    if (contentKey && requested.has(`${base}#${contentKey}`))
      keys.push(`${base}#${contentKey}`)
  }
  return keys
}

async function indexDetailFiles(root: string, sources: Iterable<ArchiveSource>): Promise<Map<string, Map<number, string[]>>> {
  const index = new Map<string, Map<number, string[]>>()
  for (const { site, id } of sources) {
    const byId = index.get(site) ?? new Map<number, string[]>()
    if (!byId.has(id)) byId.set(id, [])
    index.set(site, byId)
  }
  for (const [site, byId] of index) {
    const dir = path.join(root, site, 'api', 'posts')
    const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[]
      throw error
    })
    for (const name of names) {
      const match = DETAIL_NAME.exec(name)
      if (match) byId.get(Number(match[1]))?.push(path.join(dir, name))
    }
  }
  return index
}

async function matchingDetailFiles(files: string[], contentKeyToMatch?: string): Promise<string[]> {
  if (!contentKeyToMatch) return files
  const matched: string[] = []
  for (const file of files) {
    const result = await readDetailResult(file)
    if (result && contentKey(result) === contentKeyToMatch)
      matched.push(file)
  }
  return matched
}

function mediaPathsFromResult(site: string, result: Record<string, unknown> | null): string[] {
  const media = result?.media
  if (!Array.isArray(media))
    return []
  const paths: string[] = []
  for (const value of media) {
    if (typeof value !== 'string' || !value.startsWith('/api/'))
      continue
    paths.push(path.join(site, 'media', value.replace(/^\/+/, '')))
  }
  return paths
}

async function pruneManifest(outDir: string, site: string, removedIds: Set<number>): Promise<void> {
  const manifest = path.join(outDir, site, 'media-manifest.jsonl')
  let text: string
  try {
    text = await fs.readFile(manifest, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return
    throw error
  }
  const kept = text.split(/\r?\n/).filter((line) => {
    if (!line)
      return false
    const row = JSON.parse(line) as { sourceId?: unknown }
    return !removedIds.has(Number(row.sourceId))
  })
  await writeAtomic(manifest, kept.length ? `${kept.join('\n')}\n` : '')
}

export async function deleteArchivePosts(outDir: string, sources: ArchiveSource[]): Promise<ArchiveSource[]> {
  archiveBuilderStamp.assertCurrent()
  return withArchiveLock(path.resolve(outDir), async () => {
    const recovered = await recoverArchiveDeletion(outDir)
    const removed = await deleteArchivePostsUnlocked(outDir, sources)
    const requested = parseSources(sources)
    return [...parseSources([...recovered.filter(item => requested.has(sourceKey(item))), ...removed]).values()]
  }, 20_000)
}

async function deleteArchivePostsUnlocked(outDir: string, sources: ArchiveSource[]): Promise<ArchiveSource[]> {
  const requested = parseSources(sources)
  if (requested.size === 0)
    return []
  const root = path.resolve(outDir)
  const mergedPath = path.join(root, 'posts-merged.jsonl')
  const mergedText = await fs.readFile(mergedPath, 'utf8')
  const keptPosts: ArchiveInput[] = []
  const removedPosts: ArchiveInput[] = []
  const removedKeys = new Set<string>()
  for (const line of mergedText.split(/\r?\n/)) {
    if (!line)
      continue
    const post = JSON.parse(line) as ArchiveInput
    const matches = await matchedSources(root, post, requested)
    if (matches.length) {
      removedPosts.push(post)
      for (const key of matches) removedKeys.add(key)
    }
    else {
      keptPosts.push(post)
    }
  }

  const affected = new Set([...requested.values(), ...removedPosts.flatMap(rowSources)].map(source => mergedIdentity({ site: source.site, id: source.id })))
  const sites = new Set([...affected].map(identity => identity.split('#')[0]))
  const local = new Map(await Promise.all([...sites].map(async site => [site, await loadSiteVersions(root, root, site)] as const)))
  const detailIndex = await indexDetailFiles(root, requested.values())
  const tombstones = new Map<string, ArchiveSource>()
  const present: ArchiveSource[] = []
  const detailFiles = new Map<string, string[]>()
  for (const source of requested.values()) {
    const saved = (local.get(source.site) ?? []).filter(version => version.post.id === source.id && (!source.contentKey || source.contentKey === version.contentKey))
    const files = await matchingDetailFiles(detailIndex.get(source.site)?.get(source.id) ?? [], source.contentKey)
    if (!removedKeys.has(sourceKey(source)) && !files.length && !saved.length) continue
    detailFiles.set(sourceKey(source), files)
    present.push(source)
    if (source.contentKey) tombstones.set(sourceKey(source), source)
    for (const version of saved) {
      const exact = { site: source.site, id: source.id, contentKey: version.contentKey }
      tombstones.set(sourceKey(exact), exact)
    }
  }
  if (!present.length) return []

  const deleted = await readDeletedPosts(root, root)
  const keptKeys = new Set(keptPosts.flatMap(mergedIdentities))
  const keptImages = new Set<string>()
  for (const [site, versions] of local) {
    for (const version of versions) {
      const id = version.post.id!
      if (requested.has(sourceKey({ site, id })) || tombstones.has(sourceKey({ site, id, contentKey: version.contentKey })) || versionIsDeleted(version, site, deleted))
        continue
      for (const value of Array.isArray(version.post.media) ? version.post.media : []) {
        const raw = normalizeMedia(value)
        const image = raw && mediaLocation(root, site, raw)
        if (image) keptImages.add(path.normalize(image.relative))
      }
      const exact = mergedIdentity({ site, id, contentKey: version.contentKey })
      const base = mergedIdentity({ site, id })
      if (!affected.has(base) || keptKeys.has(exact) || (version.original && keptKeys.has(base))) continue
      const record = await postRecord(root, root, site, version.post)
      if (record) {
        keptPosts.push({ ...record, contentKey: version.contentKey })
        keptKeys.add(exact)
      }
    }
  }
  for (const identity of removedPosts.flatMap(rowSources)) {
    const base = mergedIdentity({ site: identity.site, id: identity.id })
    const identityKey = identity.contentKey ?? await sourceContentKey(root, identity)
    const exact = mergedIdentity({ ...identity, contentKey: identityKey })
    if (requested.has(base) || tombstones.has(exact) || identityTombstoned({ ...identity, contentKey: identityKey }, deleted))
      continue
    if (!keptKeys.has(exact) && (identity.contentKey || !keptKeys.has(base)))
      throw new Error(`无法恢复分组中未删除的版本 ${exact}，已保留原归档`)
  }
  for (const post of keptPosts) {
    for (const image of post.images ?? []) {
      if (image?.path)
        keptImages.add(path.normalize(image.path))
    }
  }
  const imagePaths = new Set<string>()
  for (const post of removedPosts) {
    for (const image of post.images ?? []) {
      if (image?.path)
        imagePaths.add(image.path)
    }
  }
  for (const source of present) {
    for (const file of detailFiles.get(sourceKey(source)) ?? []) {
      for (const mediaPath of mediaPathsFromResult(source.site, await readDetailResult(file)))
        imagePaths.add(mediaPath)
    }
  }
  const filesToDelete: string[] = []
  for (const imagePath of imagePaths) {
    if (keptImages.has(path.normalize(imagePath)))
      continue
    filesToDelete.push(assertInside(root, path.resolve(root, imagePath)))
  }

  keptPosts.sort(comparePostImages)
  const archivePosts = await buildArchivePosts(keptPosts, root)
  const journal: DeletionJournal = {
    before: digest(mergedText), posts: archivePosts, tombstones: [...tombstones.values()], sources: present,
    images: filesToDelete.map(file => path.relative(root, file)),
  }
  await writeAtomic(path.join(root, '.pending-deletion.json'), JSON.stringify(journal))
  await finishDeletion(root, journal)
  return present
}

interface DeletionJournal {
  before: string
  posts: ArchivePost[]
  tombstones: ArchiveSource[]
  sources: ArchiveSource[]
  images: string[]
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

// Called with the archive lock held. Every cleanup operation can be replayed.
export async function recoverArchiveDeletion(root: string): Promise<ArchiveSource[]> {
  const text = await readPreviousMerged(path.join(root, '.pending-deletion.json'))
  if (text === null) return []
  const journal = JSON.parse(text) as DeletionJournal
  await finishDeletion(root, journal)
  return journal.sources
}

async function finishDeletion(root: string, journal: DeletionJournal): Promise<void> {
  const sources = parseSources(journal.sources)
  const merged = journal.posts.map(post => JSON.stringify(post) + '\n').join('')
  const previous = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
  if (digest(previous) !== journal.before && previous !== merged)
    throw new Error('归档在删除恢复前被其他程序改写，已保留待处理记录')
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  const html = template.replace(POST_DATA_SLOT, () => JSON.stringify(journal.posts).replaceAll('<', '\\u003c'))
  await recordDeletedPosts(root, [...parseSources(journal.tombstones).values()])
  await commitArchivePair(root, html, journal.posts, previous)
  await pruneDeletedPostRows(root, journal.tombstones)

  const referenced = new Set(journal.posts.flatMap(post => post.images.flatMap(image => image.path ? [path.normalize(image.path)] : [])))
  const liveSources = new Set(journal.posts.flatMap(rowSources).map(({ site, id }) => mergedIdentity({ site, id })))
  const detailIndex = await indexDetailFiles(root, sources.values())
  const removedBySite = new Map<string, Set<number>>()
  for (const source of sources.values()) {
    const files = await matchingDetailFiles(detailIndex.get(source.site)?.get(source.id) ?? [], source.contentKey)
    for (const file of files)
      await fs.rm(assertInside(root, file), { force: true })
    if (liveSources.has(mergedIdentity({ site: source.site, id: source.id }))) continue
    const ids = removedBySite.get(source.site) ?? new Set<number>()
    ids.add(source.id)
    removedBySite.set(source.site, ids)
  }
  for (const relative of journal.images) {
    if (!referenced.has(path.normalize(relative)))
      await fs.rm(assertInside(root, path.resolve(root, relative)), { force: true })
  }
  for (const [site, ids] of removedBySite)
    await pruneManifest(root, site, ids)
  await fs.unlink(path.join(root, '.pending-deletion.json'))
}
