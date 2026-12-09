import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { archiveBuilderStamp } from './archive-builder-stamp.ts'
import { comparePostImages, type CrawlOptions, type PostImageRecord, postTags, SiteCrawler, writeMergedPostImages } from './crawler.ts'
import { deletedPostKey, readDeletedPostKeys, recordDeletedPosts } from './deleted-posts.ts'
import { archiveRootFor } from './incremental.ts'
import { readRefreshPostKeys, removeRefreshPostKeys } from './post-list-change.ts'
import { hasSiteLogin, loginSites } from './login.ts'
import { SiteAuthError } from './native-crawler.ts'

interface ArchivePost extends PostImageRecord {
  sources: Array<Pick<PostImageRecord, 'site' | 'id'>>
  places?: string[]
  video?: boolean
}

const POST_DATA_SLOT = '<!-- ARCHIVE_POSTS -->'

async function crawlSite(site: string, options: CrawlOptions): Promise<PostImageRecord[]> {
  const host = site.toLowerCase()
  const tokens = new Map(options.siteAuthTokens)
  const canLogin = !options.firecrawlApiKey && hasSiteLogin(host)
  let renewed = false
  const renew = async () => {
    if (!process.stdin.isTTY)
      throw new Error(`[${site}] Run npm run login -- ${host} in an interactive terminal to enter the CAPTCHA`)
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

async function buildArchivePosts(posts: PostImageRecord[], outDir: string): Promise<ArchivePost[]> {
  const groups = new Map<string, PostImageRecord[]>()
  for (const post of posts) {
    const body = post.content.normalize('NFC').replace(/\r\n?/g, '\n').trim()
    const key = body ? `body:${body}` : `post:${post.site}:${post.id}`
    const group = groups.get(key) ?? []
    group.push(post)
    groups.set(key, group)
  }

  const hashes = new Map<string, string>()
  const deduplicated: ArchivePost[] = []
  for (const group of groups.values()) {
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
          hash = createHash('sha256').update(await fs.readFile(file)).digest('hex')
          hashes.set(file, hash)
        }
        key = hash
      }
      if (!seen.has(key)) {
        seen.add(key)
        images.push({ ...image, path: relative.split(path.sep).map(encodeURIComponent).join('/') })
      }
    }
    const tags: string[] = []
    const places: string[] = []
    const seenTags = new Set<string>()
    const seenPlaces = new Set<string>()
    let video = false
    for (const post of group) {
      const fields = await archiveFields(outDir, post)
      if (fields.video)
        video = true
      for (const tag of fields.tags) {
        if (seenTags.has(tag))
          continue
        seenTags.add(tag)
        tags.push(tag)
      }
      for (const place of fields.places) {
        if (seenPlaces.has(place))
          continue
        seenPlaces.add(place)
        places.push(place)
      }
    }
    deduplicated.push({ ...primary, images, tags, ...(places.length ? { places } : {}), ...(video ? { video: true } : {}), sources: group.map(({ site, id }) => ({ site, id })) })
  }
  return deduplicated
}

function detailHasVideo(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => typeof item === 'string' && item.trim() !== '')
}

async function archiveFields(outDir: string, post: PostImageRecord): Promise<{ tags: string[], places: string[], video: boolean }> {
  const stored = (post.tags ?? []).map(tag => tag.trim()).filter(Boolean)
  try {
    const text = await fs.readFile(path.join(outDir, post.site, 'api', 'posts', `post_${post.id}.json`), 'utf8')
    const parsed = JSON.parse(text) as { result?: { name?: unknown, age?: unknown, household?: unknown, service?: unknown, phone?: unknown, video?: unknown, topicInfo?: { topicName?: unknown } | null } }
    const result = parsed.result ?? {}
    const topicName = typeof result.topicInfo?.topicName === 'string' ? result.topicInfo.topicName.trim() : ''
    return { tags: stored.length ? stored : postTags(result), places: topicName ? [topicName] : [], video: detailHasVideo(result.video) }
  }
  catch {
    return { tags: stored, places: [], video: false }
  }
}

async function writeArchiveFiles(posts: PostImageRecord[], outDir: string, log: (message: string) => void): Promise<void> {
  archiveBuilderStamp.assertCurrent()
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  const sorted = [...posts].sort(comparePostImages)
  const archivePosts = await buildArchivePosts(sorted, outDir)
  const data = JSON.stringify(archivePosts).replaceAll('<', '\\u003c')
  const html = template.replace(POST_DATA_SLOT, () => data)
  const output = path.join(outDir, 'index.html')
  const temporary = `${output}.${process.pid}.part`
  try {
    await fs.writeFile(temporary, html)
    await writeMergedPostImages(sorted, { outDir, log } as CrawlOptions)
    await fs.rename(temporary, output)
  }
  finally {
    await fs.rm(temporary, { force: true })
  }
  log(`archive ${sorted.length} posts -> ${archivePosts.length} content groups -> ${output}`)
}

export async function rebuildArchiveIndex(outDir: string): Promise<number> {
  archiveBuilderStamp.assertCurrent()
  const root = path.resolve(outDir)
  const merged = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
  const posts: PostImageRecord[] = []
  for (const line of merged.split(/\r?\n/)) {
    if (!line.trim())
      continue
    posts.push(JSON.parse(line) as PostImageRecord)
  }
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  posts.sort(comparePostImages)
  const archivePosts = await buildArchivePosts(posts, root)
  const data = JSON.stringify(archivePosts).replaceAll('<', '\\u003c')
  await writeAtomic(path.join(root, 'index.html'), template.replace(POST_DATA_SLOT, () => data))
  return archivePosts.length
}

export async function crawlPostArchive(sites: string[], options: CrawlOptions): Promise<void> {
  if (options.incremental)
    throw new Error('incremental crawl cannot rewrite the archive')
  const posts: PostImageRecord[] = []
  for (const site of new Set(sites)) {
    for (const post of await crawlSite(site, options))
      posts.push(post)
  }
  await writeArchiveFiles(posts, options.outDir, options.log)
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
  const parts = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean).map((segment) => {
    if (segment === '.' || segment === '..')
      return '_'
    return segment.replace(/[^a-zA-Z0-9._-]/g, '_')
  })
  const absolute = path.join(archiveRoot, host, 'media', ...parts)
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

async function loadSitePosts(outDir: string, archiveRoot: string, host: string): Promise<Map<number, StoredPost>> {
  const posts = new Map<number, StoredPost>()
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
      const match = /^post_(\d+)\.json$/.exec(name)
      if (!match)
        continue
      const id = Number(match[1])
      if (posts.has(id))
        continue
      const post = await readStoredPost(path.join(detailDir, name))
      if (post)
        posts.set(id, post)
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
        if (typeof post.id === 'number' && !posts.has(post.id))
          posts.set(post.id, post)
      }
      catch {
        // ignore a truncated trailing line
      }
    }
  }
  return posts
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

export async function publishIncrementalArchive(sites: string[], options: CrawlOptions): Promise<void> {
  const archiveRoot = archiveRootFor(options.outDir)
  const deleted = await readDeletedPostKeys(options.outDir)
  const mergedPath = path.join(archiveRoot, 'posts-merged.jsonl')
  let mergedText = ''
  try {
    mergedText = await fs.readFile(mergedPath, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
  }
  const existing: PostImageRecord[] = []
  for (const line of mergedText.split(/\r?\n/)) {
    if (!line.trim())
      continue
    try {
      const post = JSON.parse(line) as PostImageRecord
      if (typeof post.site === 'string' && typeof post.id === 'number')
        existing.push(post)
    }
    catch {
      // ignore a truncated trailing line
    }
  }
  const refreshKeys = await readRefreshPostKeys(archiveRoot)
  const kept = existing.filter(post => !deleted.has(deletedPostKey(post.site, post.id)))
  const known = new Set(kept.map(post => deletedPostKey(post.site, post.id)))
  const added: PostImageRecord[] = []
  const replaced = new Map<string, PostImageRecord | undefined>()
  for (const site of new Set(sites.map(value => value.toLowerCase()))) {
    const posts = await loadSitePosts(options.outDir, archiveRoot, site)
    for (const post of posts.values()) {
      if (typeof post.id !== 'number')
        continue
      const key = deletedPostKey(site, post.id)
      if (deleted.has(key))
        continue
      const record = refreshKeys.has(key) || !known.has(key) ? await postRecord(archiveRoot, options.outDir, site, post) : null
      if (known.has(key)) {
        if (refreshKeys.has(key))
          replaced.set(key, record ?? undefined)
        continue
      }
      if (!record)
        continue
      for (const root of hostRoots(options.outDir, archiveRoot, site)) {
        await copyIfAbsent(
          path.join(root, 'api', 'posts', `post_${record.id}.json`),
          path.join(archiveRoot, site, 'api', 'posts', `post_${record.id}.json`),
        )
      }
      known.add(key)
      added.push(record)
    }
  }
  const applied = new Set<string>()
  const keptCurrent: PostImageRecord[] = []
  for (const post of kept) {
    const key = deletedPostKey(post.site, post.id)
    if (!replaced.has(key)) {
      keptCurrent.push(post)
      continue
    }
    applied.add(key)
    const next = replaced.get(key)
    if (next)
      keptCurrent.push(next)
  }
  for (const key of refreshKeys) {
    if (deleted.has(key))
      applied.add(key)
  }
  if (added.length === 0 && applied.size === 0 && kept.length === existing.length) {
    options.log(`archive unchanged -> ${path.join(archiveRoot, 'index.html')}`)
    return
  }
  await writeArchiveFiles([...keptCurrent, ...added], archiveRoot, options.log)
  await removeRefreshPostKeys(archiveRoot, applied)
}

export interface ArchiveSource {
  site: string
  id: number
}

const SOURCE_SITE = /^[a-z0-9.-]+$/

function assertInside(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(candidate)
  const relative = path.relative(resolvedRoot, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error('Refusing to touch a path outside the archive')
  return resolved
}

function samePath(left: string, right: string): boolean {
  return path.normalize(left) === path.normalize(right)
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${Date.now()}.part`
  await fs.writeFile(temporary, content)
  try {
    await fs.rename(temporary, file)
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EEXIST') {
      await fs.rm(temporary, { force: true })
      throw error
    }
    await fs.rm(file, { force: true })
    await fs.rename(temporary, file)
  }
}

function sourceKey(source: ArchiveSource): string {
  return `${source.site}#${source.id}`
}

function parseSources(sources: ArchiveSource[]): Map<string, ArchiveSource> {
  const unique = new Map<string, ArchiveSource>()
  for (const source of sources) {
    if (!source || typeof source.site !== 'string' || !SOURCE_SITE.test(source.site) || !Number.isInteger(source.id) || source.id < 0)
      throw new Error('Invalid archive source')
    unique.set(sourceKey(source), { site: source.site, id: source.id })
  }
  return unique
}

async function detailMediaPaths(outDir: string, source: ArchiveSource): Promise<string[]> {
  const detail = path.join(outDir, source.site, 'api', 'posts', `post_${source.id}.json`)
  let text: string
  try {
    text = await fs.readFile(detail, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return []
    throw error
  }
  const parsed = JSON.parse(text) as { result?: { media?: unknown } }
  const media = parsed.result?.media
  if (!Array.isArray(media))
    return []
  const paths: string[] = []
  for (const value of media) {
    if (typeof value !== 'string' || !value.startsWith('/api/'))
      continue
    paths.push(path.join(source.site, 'media', value.replace(/^\/+/, '')))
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
  const requested = parseSources(sources)
  if (requested.size === 0)
    return []
  const root = path.resolve(outDir)
  const mergedPath = path.join(root, 'posts-merged.jsonl')
  const mergedText = await fs.readFile(mergedPath, 'utf8')
  const keptLines: string[] = []
  const keptPosts: PostImageRecord[] = []
  const removedPosts: PostImageRecord[] = []
  for (const line of mergedText.split(/\r?\n/)) {
    if (!line)
      continue
    const post = JSON.parse(line) as PostImageRecord
    if (requested.has(sourceKey(post)))
      removedPosts.push(post)
    else {
      keptLines.push(line)
      keptPosts.push(post)
    }
  }

  const keptImages = new Set<string>()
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
  for (const source of requested.values()) {
    for (const mediaPath of await detailMediaPaths(root, source))
      imagePaths.add(mediaPath)
  }
  const filesToDelete: string[] = []
  for (const imagePath of imagePaths) {
    if ([...keptImages].some(kept => samePath(kept, imagePath)))
      continue
    filesToDelete.push(assertInside(root, path.resolve(root, imagePath)))
  }

  const present: ArchiveSource[] = []
  for (const source of requested.values()) {
    const inMerged = removedPosts.some(post => post.site === source.site && post.id === source.id)
    const detail = path.join(root, source.site, 'api', 'posts', `post_${source.id}.json`)
    let hasDetail = false
    try {
      await fs.access(assertInside(root, detail))
      hasDetail = true
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
    if (inMerged || hasDetail)
      present.push(source)
  }
  if (present.length === 0)
    return []

  keptPosts.sort(comparePostImages)
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  const archivePosts = await buildArchivePosts(keptPosts, root)
  const html = template.replace(POST_DATA_SLOT, () => JSON.stringify(archivePosts).replaceAll('<', '\\u003c'))
  const previousMerged = mergedText
  const htmlPath = path.join(root, 'index.html')
  try {
    await writeAtomic(mergedPath, keptLines.length ? `${keptLines.join('\n')}\n` : '')
    await writeAtomic(htmlPath, html)
  }
  catch (error) {
    await writeAtomic(mergedPath, previousMerged).catch(() => {})
    throw error
  }
  await recordDeletedPosts(root, present)

  const removedBySite = new Map<string, Set<number>>()
  for (const source of present) {
    const ids = removedBySite.get(source.site) ?? new Set<number>()
    ids.add(source.id)
    removedBySite.set(source.site, ids)
    await fs.rm(assertInside(root, path.join(root, source.site, 'api', 'posts', `post_${source.id}.json`)), { force: true })
  }
  for (const file of filesToDelete)
    await fs.rm(file, { force: true })
  for (const [site, ids] of removedBySite)
    await pruneManifest(root, site, ids)
  return present
}
