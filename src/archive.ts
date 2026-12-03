import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { comparePostImages, type CrawlOptions, type PostImageRecord, SiteCrawler, writeMergedPostImages } from './crawler.ts'
import { recordDeletedPosts } from './deleted-posts.ts'
import { hasSiteLogin, loginSites } from './login.ts'
import { SiteAuthError } from './native-crawler.ts'

interface ArchivePost extends PostImageRecord {
  sources: Array<Pick<PostImageRecord, 'site' | 'id'>>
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
    deduplicated.push({ ...primary, images, sources: group.map(({ site, id }) => ({ site, id })) })
  }
  return deduplicated
}

export async function crawlPostArchive(sites: string[], options: CrawlOptions): Promise<void> {
  if (options.incremental)
    throw new Error('incremental crawl cannot rewrite the archive')
  const template = await fs.readFile(new URL('./archive-template.html', import.meta.url), 'utf8')
  if (!template.includes(POST_DATA_SLOT))
    throw new Error('Archive template is missing the post data slot')
  const posts: PostImageRecord[] = []
  for (const site of new Set(sites)) {
    for (const post of await crawlSite(site, options))
      posts.push(post)
  }
  posts.sort(comparePostImages)
  const archivePosts = await buildArchivePosts(posts, options.outDir)
  const data = JSON.stringify(archivePosts).replaceAll('<', '\\u003c')
  const html = template.replace(POST_DATA_SLOT, () => data)
  const output = path.join(options.outDir, 'index.html')
  const temporary = `${output}.${process.pid}.part`
  try {
    await fs.writeFile(temporary, html)
    await writeMergedPostImages(posts, options)
    await fs.rename(temporary, output)
  }
  finally {
    await fs.rm(temporary, { force: true })
  }
  options.log(`archive ${posts.length} posts -> ${archivePosts.length} content groups -> ${output}`)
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
