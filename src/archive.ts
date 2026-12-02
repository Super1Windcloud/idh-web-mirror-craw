import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { comparePostImages, type CrawlOptions, type PostImageRecord, SiteCrawler, writeMergedPostImages } from './crawler.ts'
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
