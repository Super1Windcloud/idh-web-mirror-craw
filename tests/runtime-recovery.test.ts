import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { crawlPostArchive, deleteArchivePosts, publishIncrementalArchive, rebuildArchiveIndex, recoverArchiveDeletion } from '../src/archive/archive.ts'
import { crawlDestination, pinArchiveRoot } from '../src/incremental/incremental.ts'
import { crawlAndPublish } from '../src/incremental/incremental-run.ts'
import { ARCHIVE_LOCK_FILE, withArchiveLock } from '../src/archive/archive-lock.ts'
import { crawlSites, DEFAULT_OPTIONS } from '../src/crawler/crawler.ts'
import { installSiteFiles } from '../src/crawler/staged-files.ts'
import { NativeCrawler } from '../src/crawler/native-crawler.ts'
import { contentKey } from '../src/posts/post-list-change.ts'

const host = 'fixture.example'
const post = { id: 7, title: 'fixture', content: 'current', media: ['/picture.jpg'] }
const directories: string[] = []
async function fixture() {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mirror-runtime-'))
  directories.push(outDir)
  return { ...DEFAULT_OPTIONS, outDir, incremental: true, minIntervalMs: 0, retries: 0, maxListPages: 4, log: () => {} }
}
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const dir of directories.splice(0))
    await fs.rm(dir, { recursive: true, force: true })
})

function mockSite(list = (page: number) => Response.json({ code: 0, result: { data: page === 1 ? [post] : [] } })) {
  const fetch = vi.fn(async (input: string | URL) => {
    const url = new URL(input)
    switch (url.pathname) {
      case '/api/app/post/lastPostNew': return list(Number(url.searchParams.get('page')))
      case '/api/app/post/detail': return Response.json({ code: 0, result: post })
      case '/api/app/post/hotPost': return Response.json({ hotPost: [] })
      case '/picture.jpg': return new Response('image', { headers: { 'content-type': 'image/jpeg' } })
      default: return Response.json({ code: 0, result: [] })
    }
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

test.each(['.', 'authenticated'])('full and incremental crawls share layout %s and preserve deletions', async layout => {
  const options = { ...await fixture(), incremental: false, refresh: true }
  const base = options.outDir
  const root = path.resolve(base, layout)
  await fs.writeFile(path.join(base, '.archive-layout'), layout)
  expect(crawlDestination(root, base)).toEqual({ base, managed: true })
  expect(crawlDestination(path.join(base, 'export'), base).managed).toBe(false)
  mockSite()
  await crawlAndPublish([host], options)
  const detail = path.join(root, host, 'api', 'posts', 'post_7.json')
  const merged = path.join(root, 'posts-merged.jsonl')
  const row = JSON.parse(await fs.readFile(merged, 'utf8'))
  expect(row.sources).toContainEqual(expect.objectContaining({ site: host, id: post.id }))
  expect(JSON.parse(await fs.readFile(detail, 'utf8')).result).toEqual(post)
  await fs.access(path.join(base, 'summary.json'))
  if (root !== base) {
    await expect(fs.access(path.join(base, host))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.access(path.join(base, 'posts-merged.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await crawlAndPublish([host], { ...options, incremental: true, refresh: false })
  await crawlPostArchive([host], { ...options, archiveRoot: root }, 'posts-only')
  expect(JSON.parse(await fs.readFile(merged, 'utf8')).sources).toEqual(row.sources)
  await deleteArchivePosts(root, row.sources)
  await crawlAndPublish([host], options)
  expect((await fs.readFile(merged, 'utf8')).trim()).toBe('')
  await expect(fs.access(detail)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('invalid detail responses never block a later successful incremental fetch', async () => {
  const options = await fixture()
  const file = path.join(await pinArchiveRoot(options.outDir), host, 'api', 'posts', 'post_7.json')
  const fetch = mockSite()
  const original = fetch.getMockImplementation()!
  fetch.mockImplementation(async input => new URL(input).pathname.endsWith('/post/detail')
    ? Response.json({ code: 400, msg: 'temporary' }) : original(input))
  const [failed] = await crawlAndPublish([host], options)
  expect(failed.postsFailed).toBe(1)
  await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8')).status).toBe('partial')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({ code: 0, result: { ...post, id: 99 } }))
  mockSite()
  await crawlAndPublish([host], options)
  expect(JSON.parse(await fs.readFile(file, 'utf8')).result).toEqual(post)
})

test('media errors leave a published archive with partial crawl status', async () => {
  const options = await fixture()
  const fetch = mockSite()
  const original = fetch.getMockImplementation()!
  fetch.mockImplementation(async input => new URL(input).pathname === '/picture.jpg' ? new Response(null, { status: 404 }) : original(input))
  await crawlAndPublish([host], options)
  const report = JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8'))
  expect(report).toMatchObject({ status: 'partial', publication: 'published', sites: [{ media: { failed: 1 } }] })
})

test.each([true, false])('post capture ignores legacy comment data (incremental=%s)', async incremental => {
  const options = { ...await fixture(), incremental }
  const root = incremental ? await pinArchiveRoot(options.outDir) : options.outDir
  const site = path.join(root, host)
  await fs.mkdir(site, { recursive: true })
  await fs.writeFile(path.join(site, 'pending-comments.json'), 'invalid legacy queue')
  await fs.writeFile(path.join(site, 'comments.jsonl'), JSON.stringify({ id: 123, postId: 7, img: '/reply.jpg' }))
  const fetch = mockSite()
  if (incremental) await crawlAndPublish([host], options)
  else await crawlSites([host], options)
  expect(fetch.mock.calls.some(([url]) => /comment\/|reply\.jpg/.test(String(url)))).toBe(false)
  expect(JSON.parse(await fs.readFile(path.join(site, 'posts.jsonl'), 'utf8'))).toEqual(post)
  await expect(fs.access(path.join(site, 'api', 'comments'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test.each([true, false])('only body images are downloaded and original version fields survive (incremental=%s)', async incremental => {
  const options = { ...await fixture(), incremental }
  const root = incremental ? await pinArchiveRoot(options.outDir) : options.outDir
  const site = path.join(root, host)
  const row = { ...post, media: [...post.media, '/extra.mp4?file=1'], video: ['/movie.mp4'], avatar: ['/avatar.jpg'], userInfo: { uid: 1, avatar: '/author.jpg' },
    topicInfo: { topicName: 'topic', coverImage: '/cover.jpg', bgImage: '/bg.jpg' } }
  const fetch = mockSite()
  const fallback = fetch.getMockImplementation()!
  fetch.mockImplementation(async input => new URL(input).pathname.endsWith('/post/detail')
    ? Response.json({ code: 0, result: row }) : fallback(input))
  if (incremental) {
    await crawlAndPublish([host], options)
    const merged = JSON.parse(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8'))
    expect(merged).toMatchObject({ video: true, sources: [{ contentKey: contentKey(row) }] })
    expect(merged.images).toHaveLength(1)
  }
  else await crawlSites([host], options)
  const urls = fetch.mock.calls.map(([url]) => new URL(url).pathname)
  expect(urls.filter(url => /\.(jpg|mp4)$|videoList|topic\/detail/.test(url))).toEqual(['/picture.jpg'])
  expect(JSON.parse(await fs.readFile(path.join(site, 'posts.jsonl'), 'utf8'))).toEqual(row)
  await expect(fs.access(path.join(site, 'users.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('one image download records both version owners and survives deletion of one source', async () => {
  const options = await fixture()
  const root = await pinArchiveRoot(options.outDir)
  const other = { ...post, id: 8, content: 'independent source' }
  const fetch = mockSite(page => Response.json({ code: 0, result: { data: page === 1 ? [post, other] : [] } }))
  const fallback = fetch.getMockImplementation()!
  fetch.mockImplementation(async input => {
    const url = new URL(input)
    if (url.pathname.endsWith('/post/detail') && url.searchParams.get('id') === '8')
      return Response.json({ code: 0, result: other })
    return fallback(input)
  })
  const [report] = await crawlAndPublish([host], options)
  expect(report.media.downloaded).toBe(1)
  const file = path.join(root, host, 'media-manifest.jsonl')
  const owners = async () => (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(await owners()).toEqual(expect.arrayContaining([post, other].map(row =>
    expect.objectContaining({ sourceId: row.id, contentKey: contentKey(row) }))))
  await deleteArchivePosts(root, [{ site: host, id: post.id, contentKey: contentKey(post) }])
  expect(await owners()).toMatchObject([{ sourceId: other.id, contentKey: contentKey(other) }])
  expect(await fs.readFile(path.join(root, host, 'media', 'picture.jpg'), 'utf8')).toBe('image')
})

test('replaying a legacy stage installs posts without restoring comments, profiles or unrelated media', async () => {
  const { outDir } = await fixture()
  const stage = path.join(outDir, 'stage')
  const target = path.join(outDir, host)
  await fs.mkdir(path.join(stage, 'api', 'comments'), { recursive: true })
  await fs.writeFile(path.join(stage, 'api', 'comments', 'post_7_p1.json'), '{}')
  await fs.writeFile(path.join(stage, 'comments.jsonl'), '{}')
  await fs.writeFile(path.join(stage, 'pending-comments.json'), '[]')
  await fs.writeFile(path.join(stage, 'posts.jsonl'), JSON.stringify(post))
  await fs.writeFile(path.join(stage, 'users.jsonl'), '{}')
  await fs.mkdir(path.join(stage, 'media'))
  const items = ['image', 'avatar', 'video', 'topic-bg'].map(kind => ({ kind, path: path.join('media', kind) }))
  for (const item of items) await fs.writeFile(path.join(stage, item.path), 'file')
  await fs.writeFile(path.join(stage, 'media-manifest.jsonl'), items.map(item => JSON.stringify(item)).join('\n'))
  await installSiteFiles(stage, target, 'incremental')
  expect(await fs.readdir(path.join(target, 'api'))).toEqual([])
  expect((await fs.readdir(target)).sort()).toEqual(['api', 'media', 'media-manifest.jsonl', 'posts.jsonl'])
  expect(await fs.readdir(path.join(target, 'media'))).toEqual(['image'])
  expect(JSON.parse(await fs.readFile(path.join(target, 'media-manifest.jsonl'), 'utf8'))).toEqual(items[0])
})

test.each(['topic', 'hot'])('%s-only IDs are checked against exact deleted and saved versions', async source => {
  const options = { ...await fixture(), adaptiveTopicPages: true }
  const root = await pinArchiveRoot(options.outDir)
  await fs.mkdir(root, { recursive: true })
  const old = { ...post, title: 'old' }
  await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), JSON.stringify({ site: host, id: post.id, contentKey: contentKey(old) }))
  const fetch = mockSite(() => Response.json({ code: 0, result: { data: [] } }))
  const original = fetch.getMockImplementation()!
  let current = old
  fetch.mockImplementation(async input => {
    const url = new URL(input)
    if (url.pathname.endsWith('/post/detail')) return Response.json({ code: 0, result: current })
    if (source === 'topic' && url.pathname.endsWith('/topic/hot')) return Response.json({ code: 0, result: [{ id: 1 }] })
    if (source === 'hot' && url.pathname.endsWith('/post/hotPost')) return Response.json({ hotPost: [{ id: post.id }] })
    return original(input)
  })
  vi.spyOn(NativeCrawler.prototype, 'postJson').mockResolvedValue({ code: 0, result: { data: [{ id: post.id }] } })
  expect((await crawlAndPublish([host], options))[0].newVersions).toBe(0)
  current = post
  expect((await crawlAndPublish([host], options))[0].newVersions).toBe(1)
  expect((await crawlAndPublish([host], options))[0].newVersions).toBe(0)
})

test('archive refresh waits for the owner and replaces a cached empty list with fresh data', async () => {
  const options = await fixture()
  const fetch = mockSite()
  const api = path.join(options.outDir, host, 'api')
  await fs.mkdir(api, { recursive: true })
  for (const page of [1, 2])
    await fs.writeFile(path.join(api, `list_lastPostNew_p${page}.json`), JSON.stringify({ code: 0, result: { data: [] } }))
  let build: Promise<void> | undefined
  await withArchiveLock(options.outDir, async () => {
    build = crawlPostArchive([host], { ...options, incremental: false, refresh: true })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(fetch).not.toHaveBeenCalled()
  })
  await build
  expect(await fs.readFile(path.join(options.outDir, 'index.html'), 'utf8')).toContain(post.content)
  const merged = JSON.parse(await fs.readFile(path.join(options.outDir, 'posts-merged.jsonl'), 'utf8'))
  expect(merged.id).toBe(post.id)
  expect(merged.images[0].path).toBe(`${host}/media/picture.jpg`)
  const list = JSON.parse(await fs.readFile(path.join(api, 'list_lastPostNew_p1.json'), 'utf8'))
  expect(list.result.data[0].id).toBe(post.id)
  await expect(fs.access(path.join(api, 'list_lastPostNew_p2.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readFile(path.join(options.outDir, host, 'media', 'picture.jpg'), 'utf8')).toBe('image')
})

test('a deletion can finish during a full archive crawl and invalidates its staged result', async () => {
  const options = { ...await fixture(), incremental: false, refresh: true }
  const initial = mockSite()
  const service = initial.getMockImplementation()!
  await crawlPostArchive([host], options)
  const next = { id: 8, title: 'new', content: 'new archive post', media: [] }
  const fetching = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let firstPages = 0
  initial.mockImplementation(async input => {
    const url = new URL(input)
    if (url.pathname.endsWith('/post/lastPostNew') && url.searchParams.get('page') === '1') {
      firstPages++
      return Response.json({ code: 0, result: { data: [post, next] } })
    }
    if (url.pathname.endsWith('/post/lastPostNew') && url.searchParams.get('page') === '2' && firstPages === 1) {
      fetching.resolve()
      await resume.promise
    }
    if (url.pathname.endsWith('/post/detail') && url.searchParams.get('id') === String(next.id))
      return Response.json({ code: 0, result: next })
    return service(input)
  })

  const running = crawlPostArchive([host], options)
  await fetching.promise
  const source = { site: host, id: post.id, contentKey: contentKey(post) }
  let removed = false
  const deleting = deleteArchivePosts(options.outDir, [source]).then(result => {
    removed = true
    return result
  })
  const mergedPath = path.join(options.outDir, 'posts-merged.jsonl')
  try {
    await expect.poll(() => removed, { timeout: 1000 }).toBe(true)
    expect(await deleting).toEqual([source])
    expect(await fs.readFile(mergedPath, 'utf8')).toBe('')
    const cached = JSON.parse(await fs.readFile(path.join(options.outDir, host, 'api', 'list_lastPostNew_p1.json'), 'utf8'))
    expect(cached.result.data).toEqual([{}])
  }
  finally {
    resume.resolve()
    await Promise.all([running, deleting])
  }

  expect(firstPages).toBe(2)
  const merged = JSON.parse(await fs.readFile(mergedPath, 'utf8'))
  expect(merged.id).toBe(next.id)
  expect(JSON.parse(await fs.readFile(path.join(options.outDir, host, 'api', 'list_lastPostNew_p1.json'), 'utf8')).result.data).toEqual([{}, next])
  await expect(fs.access(path.join(options.outDir, host, 'api', 'posts', `post_${post.id}.json`))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.access(path.join(options.outDir, host, 'media', 'picture.jpg'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('an incomplete full archive keeps completed caches for a later run without publishing', async () => {
  const options = { ...await fixture(), incremental: false, refresh: true }
  const index = path.join(options.outDir, 'index.html')
  await fs.writeFile(index, '<html>previous</html>')
  mockSite(page => Response.json({ code: page === 2 ? 500 : 0, result: { data: page === 1 ? [post] : [] } }))

  await expect(crawlPostArchive([host], options)).rejects.toThrow('post discovery incomplete')
  const list = JSON.parse(await fs.readFile(path.join(options.outDir, host, 'api', 'list_lastPostNew_p1.json'), 'utf8'))
  expect(list.result.data[0].id).toBe(post.id)
  expect(await fs.readFile(index, 'utf8')).toBe('<html>previous</html>')
  await expect(fs.access(path.join(options.outDir, 'posts-merged.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('simultaneous stale lock recovery keeps writers mutually exclusive', async () => {
  const { outDir } = await fixture()
  await fs.writeFile(path.join(outDir, ARCHIVE_LOCK_FILE), JSON.stringify({ pid: 2147483646 }))
  let writers = 0
  let peak = 0
  const take = () => withArchiveLock(outDir, async () => {
    peak = Math.max(peak, ++writers)
    await new Promise(resolve => setTimeout(resolve, 60))
    writers--
  })
  await Promise.all([take(), take(), take()])
  expect(peak).toBe(1)
})

test('main list business failures are reported and later pages are scanned', async () => {
  const options = await fixture()
  const pages: number[] = []
  mockSite(page => {
    pages.push(page)
    return Response.json(page <= 2 ? { code: 503 } : { code: 0, result: { data: page === 3 ? [post] : [] } })
  })
  await expect(crawlSites([host], options)).rejects.toThrow('主列表抓取不完整')
  expect(pages).toContain(3)
  expect(await fs.readFile(path.join(options.outDir, host, 'posts.jsonl'), 'utf8')).toContain(post.content)
})

test.each(['topic', 'hot', 'category', 'topic-hot'])('manual increment reports invalid %s responses and continues discovery', async kind => {
  const options = await fixture()
  const fetch = mockSite(() => Response.json({ code: 0, result: { data: [] } }))
  const fallback = fetch.getMockImplementation()!
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/topic/hot'))
      return Response.json({ code: kind === 'topic-hot' ? 503 : 0, result: [{ id: 8 }] })
    if (url.pathname.endsWith('/topic/classList') && kind === 'category')
      return Response.json({ code: 0, result: [{ cateId: 2 }] })
    if (url.pathname.endsWith('/topic/list')) {
      const page = Number(url.searchParams.get('page'))
      return Response.json({ code: 0, result: { current_page: page === 1 ? 9 : page, data: [] } })
    }
    if (url.pathname.endsWith('/post/getListByTopicId')) {
      const { page } = JSON.parse(String(init?.body))
      if (kind === 'topic' && page <= 2) return Response.json({ code: 503 })
      return Response.json({ code: 0, result: { current_page: String(page), data: page === 3 ? [post] : [] } })
    }
    if (url.pathname.endsWith('/post/hotPost') && kind === 'hot')
      return Response.json({ code: 503, hotPost: [] })
    return fallback(input)
  })
  const [report] = await crawlAndPublish([host], options)
  const summary = JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8'))
  expect(summary.status).toBe('partial')
  expect(report.failures.length).toBeGreaterThan(0)
  if (kind === 'topic') {
    expect(report.failures.map(failure => failure.id)).toEqual(['8:1', '8:2'])
    expect(report.fetchedThisRun).toBe(1)
  }
})

test('wrong main page and malformed list entries fail discovery without poisoning caches', async () => {
  const options = { ...await fixture(), incremental: false }
  mockSite(page => Response.json({ code: 0, result: { current_page: 1, data: page === 1 ? [{}] : [post] } }))
  await expect(crawlSites([host], options)).rejects.toThrow('主列表抓取不完整')
  const summary = JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8'))
  expect(summary.sites[0].failures.filter((row: { kind: string }) => row.kind === 'list')).toHaveLength(4)
  expect((await fs.readdir(path.join(options.outDir, host, 'api'))).filter(name => name.startsWith('list_lastPostNew'))).toEqual([])
})

test('ordinary crawl rechecks cached empty pages, preserves scrubbed slots and records its live end', async () => {
  const options = { ...await fixture(), incremental: false, maxListPages: 6 }
  const api = path.join(options.outDir, host, 'api')
  await fs.mkdir(api, { recursive: true })
  for (const page of [1, 2, 3, 4])
    await fs.writeFile(path.join(api, `list_lastPostNew_p${page}.json`), JSON.stringify({ code: 0, result: { data: page <= 2 ? [{}] : [] } }))
  const pages: number[] = []
  mockSite(page => {
    pages.push(page)
    return Response.json({ code: 0, result: { current_page: page, data: page === 3 ? [post] : [] } })
  })
  const [report] = await crawlSites([host], options)
  expect(pages).toEqual([3, 4, 5])
  expect(report.endPages.main).toBe(5)
  expect(report.fetchedThisRun).toBe(1)
  expect(await fs.readdir(api)).not.toContain('list_lastPostNew_p4.json')
  expect(await fs.readdir(api)).not.toContain('list_lastPostNew_p5.json')
})

test('two cached empty pages and one wrong page cannot hide a new third page', async () => {
  const options = { ...await fixture(), incremental: false, maxListPages: 5 }
  const api = path.join(options.outDir, host, 'api')
  await fs.mkdir(api, { recursive: true })
  for (const page of [1, 2, 3]) {
    const result = { current_page: page === 3 ? 1 : page, data: page === 3 ? [{ id: 9 }] : [] }
    await fs.writeFile(path.join(api, `list_lastPostNew_p${page}.json`), JSON.stringify({ code: 0, result }))
  }
  const pages: number[] = []
  mockSite(page => {
    pages.push(page)
    return Response.json({ code: 0, result: { current_page: page, data: page === 3 ? [post] : [] } })
  })
  const [report] = await crawlSites([host], options)
  expect(pages).toEqual([1, 2, 3, 4, 5])
  expect(report.fetchedThisRun).toBe(1)
  expect(JSON.parse(await fs.readFile(path.join(api, 'list_lastPostNew_p3.json'), 'utf8')).result.data).toEqual([post])
})

test('full archive refresh adds a changed version without replacing the original', async () => {
  const options = { ...await fixture(), incremental: false, refresh: true }
  const dir = path.join(options.outDir, host, 'api/posts')
  const prior = { ...post, content: 'older content' }
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'post_7.json'), JSON.stringify({ code: 0, result: prior }))
  const fetch = mockSite()
  await crawlPostArchive([host], options)
  await crawlPostArchive([host], options)
  expect(fetch.mock.calls.filter(([input]) => String(input).includes('post/detail'))).toHaveLength(1)
  const index = await fs.readFile(path.join(options.outDir, 'posts-merged.jsonl'), 'utf8')
  expect(index).toContain(prior.content)
  expect(index).toContain(post.content)
  expect(await fs.readdir(dir)).toContain('post_7_' + contentKey(post) + '.json')
})

test.each(['previous', 'deleted', 'unchanged'])('ordinary refresh verifies %s content and preserves original versions', async state => {
  const options = { ...await fixture(), incremental: false, refresh: true }
  const dir = path.join(options.outDir, host, 'api/posts')
  await fs.mkdir(dir, { recursive: true })
  const prior = state === 'unchanged' ? post : { ...post, content: 'older' }
  const original = path.join(dir, 'post_7.json')
  if (state === 'deleted')
    await fs.writeFile(path.join(options.outDir, 'deleted-posts.jsonl'), JSON.stringify({ site: host, id: post.id, contentKey: contentKey(prior) }))
  else {
    await fs.writeFile(original, JSON.stringify({ code: 0, result: prior }))
    await fs.writeFile(path.join(options.outDir, host, 'posts.jsonl'), JSON.stringify(prior))
  }
  const fetch = mockSite()
  const [report] = await crawlSites([host], options)
  expect(fetch.mock.calls.filter(([input]) => String(input).includes('post/detail'))).toHaveLength(1)
  expect(report.newVersions).toBe(state === 'unchanged' ? 0 : 1)
  if (state !== 'deleted') expect(JSON.parse(await fs.readFile(original, 'utf8')).result).toEqual(prior)
  if (state !== 'unchanged')
    expect(JSON.parse(await fs.readFile(path.join(dir, 'post_7_' + contentKey(post) + '.json'), 'utf8')).result).toEqual(post)
})

test('an index without source data or creation time cannot suppress a changed detail or cause duplicate versions', async () => {
  const options = await fixture()
  const root = await pinArchiveRoot(options.outDir)
  const old = { ...post, content: 'older' }
  const prior = { ...old, site: host, images: [], sources: [{ site: host, id: post.id, contentKey: contentKey(old) }] }
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(path.join(root, 'posts-merged.jsonl'), JSON.stringify(prior) + '\n')
  const fetch = mockSite()
  const [first] = await crawlAndPublish([host], options)
  expect(first.fetchedThisRun).toBe(1)
  const merged = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
  expect(merged).toContain(post.content)
  expect(merged).toContain(old.content)
  expect((await crawlAndPublish([host], options))[0].fetchedThisRun).toBe(0)
  expect(fetch.mock.calls.filter(([input]) => String(input).includes('post/detail'))).toHaveLength(1)
})

test('site timing separates request attempts, retry waits and media skips', async () => {
  const options = await fixture()
  const fetch = mockSite()
  const response = fetch.getMockImplementation()!
  let first = true
  fetch.mockImplementation(async input => {
    if (first && new URL(input).pathname === '/api/app/post/lastPostNew') {
      first = false
      return new Response(null, { status: 429, headers: { 'retry-after': '0.001' } })
    }
    return response(input)
  })

  const [report] = await crawlSites([host], { ...options, retries: 1, minIntervalMs: 5 })
  const measured = report!.performance!
  expect(measured.requests.mainList).toMatchObject({ operations: 3, attempts: 4, retries: 1, statusCodes: { 200: 3, 429: 1 } })
  expect(measured.requests.mainList!.retryBackoffMs).toBeGreaterThan(0)
  expect(measured.requests.mainList!.rateLimitWaitMs).toBeGreaterThan(0)
  expect(measured.requests.postDetail).toMatchObject({ attempts: 1 })
  expect(measured.requests).not.toHaveProperty('comments')
  expect(measured.requests.media).toMatchObject({ attempts: 1 })
  expect(measured.phaseWallMs.discovery).toBeGreaterThan(0)
  expect(report!.media).toMatchObject({ downloadedBytes: 5, skippedBytes: 0, totalBytes: 5 })

  const [next] = await crawlSites([host], options)
  expect(next!.media.skipped).toBe(1)
  expect(next!.media).toMatchObject({ downloadedBytes: 0, skippedBytes: 5, totalBytes: 5 })
  expect(next!.performance!.requests.media).toBeUndefined()
})

test('scheduled topic scans shorten one run and then recover newly visible deep posts', async () => {
  const options = { ...await fixture(), adaptiveTopicPages: true, maxListPages: 8 }
  const other = { id: 8, title: 'topic-only', content: 'always scanned', media: [] }
  const deep = { id: 9, title: 'new deep post', content: 'found on the next full scan', media: [] }
  let live = post
  let includeDeep = false
  const fallback = mockSite(page => Response.json({ code: 0, result: { data: page === 1 ? [live] : [] } })).getMockImplementation()!
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/api/app/topic/hot')
      return Response.json({ code: 0, result: [{ id: 1 }, { id: 2 }] })
    if (url.pathname === '/api/app/post/detail') {
      const id = Number(url.searchParams.get('id'))
      return Response.json({ code: 0, result: [live, other, deep].find(row => row.id === id) })
    }
    if (url.pathname === '/api/app/post/getListByTopicId') {
      const { topicId, page } = JSON.parse(String(init?.body)) as { topicId: number; page: number }
      const row = page === 4 && topicId === 2 ? other : page === 4 && includeDeep ? deep : live
      return Response.json({ code: 0, result: {
        current_page: page, last_page: 4, per_page: 16, total: 64, data: page <= 4 ? [{ id: row.id }] : [],
      } })
    }
    return fallback(input)
  })

  const [first] = await crawlAndPublish([host], options)
  expect(first!.topicPagination).toMatchObject([
    { topicId: 1, mode: 'full', pages: 6, topicOnlyIds: 0, baseline: { pagination: '4:16:64' } },
    { topicId: 2, mode: 'full', pages: 6, topicOnlyIds: 1 },
  ])
  live = { ...post, content: 'new version still found in the main list' }
  includeDeep = true
  const [second] = await crawlAndPublish([host], options)
  expect(second!.topicPagination).toMatchObject([
    { topicId: 1, mode: 'prefix', pages: 3 },
    { topicId: 2, mode: 'full', pages: 6 },
  ])
  expect(second!.performance!.requests.mainList!.attempts).toBe(first!.performance!.requests.mainList!.attempts)
  expect(second!.performance!.requests.topicPosts!.attempts).toBe(9)
  expect(second!.newVersions).toBe(1)

  const [third] = await crawlAndPublish([host], options)
  expect(third!.topicPagination?.[0]).toMatchObject({ mode: 'full', pages: 6, topicOnlyIds: 1 })
  expect(third!.fetchedThisRun).toBe(1)
  const merged = await fs.readFile(path.join(await pinArchiveRoot(options.outDir), 'posts-merged.jsonl'), 'utf8')
  expect(merged).toContain(deep.content)
})

test.each(['metadata', 'expired', 'error', 'media', 'discovery', 'morning'])('topic pagination checks %s before reusing a baseline', async reason => {
  const options = { ...await fixture(), adaptiveTopicPages: true, maxListPages: 8 }
  let first = true
  const fallback = mockSite().getMockImplementation()!
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/api/app/topic/hot')
      return Response.json({ code: 0, result: [{ id: 1 }] })
    if (url.pathname === '/api/app/post/getListByTopicId') {
      const { page } = JSON.parse(String(init?.body)) as { page: number }
      if (!first && reason === 'error' && page === 2)
        return Response.json({ code: 503, result: { data: [] } })
      return Response.json({ code: 0, result: {
        current_page: page, last_page: 4, per_page: 16, total: !first && reason === 'metadata' ? 65 : 64,
        data: page <= 4 ? [{ id: post.id }] : [],
      } })
    }
    return fallback(input)
  })
  await crawlAndPublish([host], options)
  first = false
  if (reason === 'expired' || reason === 'media' || reason === 'discovery') {
    const file = path.join(options.outDir, 'summary.json')
    const summary = JSON.parse(await fs.readFile(file, 'utf8'))
    if (reason === 'expired')
      summary.sites[0].topicPagination[0].baseline.fullAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    else {
      summary.status = 'partial'
      summary.sites[0].failures = [{ kind: reason === 'media' ? 'media' : 'list' }]
    }
    await fs.writeFile(file, JSON.stringify(summary))
  }
  const [report] = await crawlAndPublish([host], { ...options, refreshTopicBaseline: reason === 'morning' })
  if (reason === 'media') {
    expect(report!.topicPagination?.[0]).toMatchObject({ mode: 'prefix', pages: 3 })
    return
  }
  expect(report!.topicPagination?.[0]).toMatchObject({ mode: reason === 'error' ? 'incomplete' : 'full', pages: 6 })
  if (reason === 'error') {
    expect(report!.topicPagination?.[0]?.baseline).toBeUndefined()
    expect(report!.failures).toContainEqual(expect.objectContaining({ kind: 'topic-posts', id: '1:2' }))
  }
})

test('archive index rebuild shares detail reads while keeping same-ID versions separate', async () => {
  const { outDir } = await fixture()
  const previous = { id: post.id, content: 'old archive text', topicInfo: { topicName: 'old topic' }, video: [] }
  const next = { id: post.id, content: 'separate newer archive text', topicInfo: { topicName: 'new topic' }, video: ['new.mp4'] }
  const oldKey = contentKey(previous)
  const newKey = contentKey(next)
  const detail = path.join(outDir, host, 'api', 'posts')
  await fs.mkdir(detail, { recursive: true })
  await fs.writeFile(path.join(detail, `post_${post.id}.json`), JSON.stringify({ code: 0, result: previous }))
  await fs.writeFile(path.join(detail, `post_${post.id}_${newKey}.json`), JSON.stringify({ code: 0, result: next }))
  const row = { site: host, id: post.id, createTime: '2026-12-11', title: post.title, images: [] }
  const merged = path.join(outDir, 'posts-merged.jsonl')
  await fs.writeFile(merged, [
    { ...row, content: previous.content },
    { ...row, content: previous.content, contentKey: oldKey },
    { ...row, content: next.content, contentKey: newKey },
  ].map(value => JSON.stringify(value)).join('\n') + '\n')

  const read = vi.spyOn(fs, 'readFile')
  expect(await rebuildArchiveIndex(outDir)).toBe(2)
  const reads = read.mock.calls.map(([file]) => String(file)).filter(file => file.startsWith(detail)).map(file => path.basename(file))
  expect(reads.sort()).toEqual([`post_${post.id}.json`, `post_${post.id}_${oldKey}.json`, `post_${post.id}_${newKey}.json`].sort())
  const rebuilt = (await fs.readFile(merged, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(rebuilt.find(row => row.content === previous.content)).toMatchObject({ places: ['old topic'], sources: [{ contentKey: oldKey }] })
  expect(rebuilt.find(row => row.content === next.content)).toMatchObject({ places: ['new topic'], sources: [{ contentKey: newKey }], video: true })
})

test('parallel staging waits for both sites and records a partial run after a failed scan', async () => {
  const options = await fixture()
  const second = 'second.example'
  const proceed = Promise.withResolvers<void>()
  const started = new Set<string>()
  const fetch = mockSite()
  const response = fetch.getMockImplementation()!
  fetch.mockImplementation(async input => {
    const url = new URL(input)
    if (url.pathname === '/api/app/post/lastPostNew' && url.searchParams.get('page') === '1') {
      started.add(url.hostname)
      await proceed.promise
      if (url.hostname === host)
        return Response.json({ code: 503 })
    }
    return response(input)
  })

  const running = crawlAndPublish([host, second], { ...options, parallelSites: true })
  try {
    await expect.poll(() => [...started].sort()).toEqual([host, second])
    await expect(fs.access(path.join(options.outDir, 'summary.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  }
  finally {
    proceed.resolve()
    await expect(running).rejects.toThrow('主列表抓取不完整')
  }
  const summary = JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8'))
  expect(summary.status).toBe('partial')
  expect(summary.sites.map((site: { site: string }) => site.site)).toEqual([host, second])
  expect(summary.sites[1].media.downloaded).toBe(1)
  const archived = await fs.readFile(path.join(await pinArchiveRoot(options.outDir), 'posts-merged.jsonl'), 'utf8')
  expect(JSON.parse(archived).site).toBe(second)
})

test('a reused ID survives an old keyed deletion after the original detail was pruned', async () => {
  const options = await fixture()
  mockSite()
  await fs.writeFile(path.join(options.outDir, 'deleted-posts.jsonl'), JSON.stringify({ site: host, id: post.id, contentKey: contentKey({ ...post, content: 'previous' }) }))
  await crawlSites([host], options)
  await publishIncrementalArchive([host], options)
  expect(JSON.parse(await fs.readFile(path.join(options.outDir, 'posts-merged.jsonl'), 'utf8')).content).toBe(post.content)
})

test('retry restores a missing archive image and a failed tombstone write preserves both indexes', async () => {
  const options = await fixture()
  mockSite()
  await crawlSites([host], { ...options, downloadMedia: false })
  const mergedFile = path.join(options.outDir, 'posts-merged.jsonl')
  const htmlFile = path.join(options.outDir, 'index.html')
  await publishIncrementalArchive([host], options)
  expect(JSON.parse(await fs.readFile(mergedFile, 'utf8')).images[0].path).toBeNull()
  await crawlSites([host], options)
  await publishIncrementalArchive([host], options)
  const merged = await fs.readFile(mergedFile, 'utf8')
  const html = await fs.readFile(htmlFile, 'utf8')
  expect(JSON.parse(merged).images[0].path).toBe(host + '/media/picture.jpg')
  expect(html).toContain(host + '/media/picture.jpg')
  const rename = fs.rename
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith('deleted-posts.jsonl'))
      throw new Error('fixture disk full')
    return rename(from, to)
  })
  await expect(deleteArchivePosts(options.outDir, [{ site: host, id: post.id, contentKey: contentKey(post) }])).rejects.toThrow('fixture disk full')
  expect(await fs.readFile(mergedFile, 'utf8')).toBe(merged)
  expect(await fs.readFile(htmlFile, 'utf8')).toBe(html)
})

test('body stalls abort JSON requests and remove incomplete media', async () => {
  const options = await fixture()
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'image/jpeg' })
    response.write('incomplete')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('missing fixture address')
    const origin = 'http://127.0.0.1:' + address.port
    const client = new NativeCrawler(origin, { ...options, timeoutMs: 150 })
    await expect(client.getJson('slow')).rejects.toThrow()
    const file = path.join(options.outDir, 'picture.jpg')
    await expect(client.downloadTo(origin, file)).rejects.toThrow()
    expect(await fs.readdir(options.outDir)).toEqual([])
  }
  finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('layout survives missing indexes and a later nested directory', async () => {
  const { outDir } = await fixture()
  const data = path.join(outDir, 'data')
  const nested = path.join(data, 'authenticated')
  expect(await pinArchiveRoot(data)).toBe(nested)
  await fs.mkdir(path.join(data, host, 'api', 'posts'), { recursive: true })
  expect(await pinArchiveRoot(data)).toBe(nested)
  const legacy = path.join(outDir, 'legacy')
  expect(await pinArchiveRoot(legacy)).toBe(legacy)
  await fs.mkdir(path.join(legacy, 'authenticated'))
  expect(await pinArchiveRoot(legacy)).toBe(legacy)
})

test('queued cleanup finishes after the detail and visible row are already gone', async () => {
  const options = await fixture()
  mockSite()
  await crawlSites([host], options)
  await publishIncrementalArchive([host], options)
  const file = path.join(options.outDir, host, 'media', 'picture.jpg')
  const original = fs.rm
  const failure = vi.spyOn(fs, 'rm').mockImplementation(async (name, options) => {
    if (name === file) throw new Error('busy image')
    return original(name, options)
  })
  const source = { site: host, id: post.id, contentKey: contentKey(post) }
  await expect(deleteArchivePosts(options.outDir, [source])).rejects.toThrow('busy image')
  expect(await fs.readFile(path.join(options.outDir, 'posts-merged.jsonl'), 'utf8')).toBe('')
  failure.mockRestore()
  await withArchiveLock(options.outDir, () => recoverArchiveDeletion(options.outDir))
  await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.access(path.join(options.outDir, '.pending-deletion.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('incremental fetch allows deletion, rechecks its staged snapshot and writes run reports', async () => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  await crawlAndPublish([host], options)
  const root = await pinArchiveRoot(options.outDir)
  const summary = path.join(options.outDir, 'summary.json')
  const first = JSON.parse(await fs.readFile(summary, 'utf8'))
  expect(first.status).toBe('published')
  expect(first.sites[0].fetchedThisRun).toBe(1)
  const fetching = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let waited = false
  const fetch = mockSite()
  const impl = fetch.getMockImplementation()!
  fetch.mockImplementation(async input => {
    if (!waited && String(input).includes('lastPostNew')) {
      waited = true
      fetching.resolve()
      await proceed.promise
    }
    return impl(input)
  })
  const running = crawlAndPublish([host], options)
  await fetching.promise
  try {
    await deleteArchivePosts(root, [{ site: host, id: post.id, contentKey: contentKey(post) }])
  }
  finally { proceed.resolve() }
  await running
  expect(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')).toBe('')
  const latest = JSON.parse(await fs.readFile(summary, 'utf8'))
  expect(latest.sites[0].fetchedThisRun).toBe(0)
  expect(latest.runId).not.toBe(first.runId)
  const history = path.join(options.outDir, 'runs')
  const statuses = await Promise.all((await fs.readdir(history)).map(async file => JSON.parse(await fs.readFile(path.join(history, file), 'utf8')).status))
  expect(statuses).toContain('superseded')
})

test('unchanged publication skips detail bodies and HTML, then invalidates on an edited detail', async () => {
  const options = await fixture()
  mockSite()
  await crawlSites([host], options)
  await publishIncrementalArchive([host], options)
  const detail = path.join(options.outDir, host, 'api', 'posts', 'post_7.json')
  const read = vi.spyOn(fs, 'readFile')
  expect(await publishIncrementalArchive([host], options)).toBe('unchanged')
  const files = read.mock.calls.map(call => String(call[0]))
  expect(files).not.toContain(detail)
  expect(files).not.toContain(path.join(options.outDir, 'index.html'))
  await fs.writeFile(detail, JSON.stringify({ code: 0, result: { ...post, title: 'changed' } }))
  expect(await publishIncrementalArchive([host], options)).toBe('published')
})

test('failed installation leaves a replayable run and retries JSONL deltas only once', async () => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  const root = await pinArchiveRoot(options.outDir)
  const merged = path.join(root, 'posts-merged.jsonl')
  const rename = fs.rename
  const fail = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === merged) throw new Error('fixture publish failure')
    return rename(from, to)
  })
  await expect(crawlAndPublish([host], options)).rejects.toThrow('fixture publish failure')
  const latest = path.join(options.outDir, 'summary.json')
  expect(JSON.parse(await fs.readFile(latest, 'utf8')).status).toBe('publish-failed')
  fail.mockRestore()
  await crawlAndPublish([host], options)
  const posts = await fs.readFile(path.join(root, host, 'posts.jsonl'), 'utf8')
  expect(posts.trim().split('\n')).toHaveLength(1)
  expect(JSON.parse(await fs.readFile(merged, 'utf8')).id).toBe(post.id)
  expect(JSON.parse(await fs.readFile(latest, 'utf8')).publication).toBe('unchanged')
})

test('native requests retain low-level diagnostics without leaking credentials in reports', async () => {
  const options = await fixture()
  const token = 'fixture-secret'
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed ' + token), { code: 'ECONNRESET' }) })
  })
  const client = new NativeCrawler('https://' + host, options, token)
  await expect(client.getJson('post/lastPostNew')).rejects.toThrow(/^fetch failed → ECONNRESET socket closed \[redacted\]$/)
})

test('a failed preflight records a run without publishing', async () => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  await expect(crawlAndPublish([host], options, async () => { throw new Error('fixture auth expired') })).rejects.toThrow('fixture auth expired')
  const latest = JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8'))
  expect(latest.status).toBe('failed')
  expect(latest.error).toBe('fixture auth expired')
  await expect(fs.access(path.join(await pinArchiveRoot(options.outDir), 'index.html'))).rejects.toThrow()
})

test.each([true, false])('a cache write failure preserves publication and later deletions (history writable: %s)', async (historyWritable) => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  const root = await pinArchiveRoot(options.outDir)
  const pending = path.join(path.dirname(root), '.' + path.basename(root) + '-crawl-work', 'ready.json')
  const rename = fs.rename
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === path.join(root, '.publication-state.json')) throw new Error('fixture cache write failure')
    if (!historyWritable && path.dirname(String(to)) === path.join(options.outDir, 'runs'))
      throw new Error('fixture history write failure')
    return rename(from, to)
  })
  await expect(crawlAndPublish([host], options)).rejects.toThrow(historyWritable ? 'fixture cache write failure' : 'fixture history write failure')
  fault.mockRestore()
  const run = JSON.parse(await fs.readFile(pending, 'utf8'))
  const history = path.join(options.outDir, 'runs', run.id + '.json')
  if (historyWritable)
    expect(JSON.parse(await fs.readFile(history, 'utf8')).status).toBe('published')
  else
    await expect(fs.access(history)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(JSON.parse(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')).id).toBe(post.id)
  expect(await fs.readFile(path.join(root, 'index.html'), 'utf8')).toContain(post.content)
  await deleteArchivePosts(root, [{ site: host, id: post.id, contentKey: contentKey(post) }])
  await crawlAndPublish([host], options)
  expect(JSON.parse(await fs.readFile(history, 'utf8'))).toMatchObject({ status: 'published', runId: run.id })
  expect(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')).toBe('')
})

test.runIf(process.platform === 'win32')('incremental publication retries sharing violations on both indexes', async () => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  const root = await pinArchiveRoot(options.outDir)
  const blocked = new Map([
    [path.join(root, 'posts-merged.jsonl'), 'EBUSY'],
    [path.join(root, 'index.html'), 'EACCES'],
  ])
  const rename = fs.rename
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    const code = blocked.get(String(to))
    if (code) {
      blocked.delete(String(to))
      throw Object.assign(new Error('temporarily busy'), { code })
    }
    return rename(from, to)
  })
  await crawlAndPublish([host], options)
  expect(blocked.size).toBe(0)
  expect(JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8')).status).toBe('published')
  expect(await fs.readFile(path.join(root, 'index.html'), 'utf8')).toContain(post.content)
})

test('a failed first HTML rename leaves the run unpublished and retryable', async () => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  const root = await pinArchiveRoot(options.outDir)
  const rename = fs.rename
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === path.join(root, 'index.html')) throw new Error('fixture index rename failure')
    return rename(from, to)
  })
  await expect(crawlAndPublish([host], options)).rejects.toThrow('fixture index rename failure')
  fault.mockRestore()
  const first = JSON.parse(await fs.readFile(path.join(options.outDir, 'summary.json'), 'utf8'))
  expect(first.status).toBe('publish-failed')
  await expect(fs.access(path.join(root, 'posts-merged.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  await crawlAndPublish([host], options)
  const history = JSON.parse(await fs.readFile(path.join(options.outDir, 'runs', first.runId + '.json'), 'utf8'))
  expect(history.status).toBe('published')
})

test.each(['history', 'summary'])('recovers a failed %s report without republishing the archive', async (target) => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  const root = await pinArchiveRoot(options.outDir)
  const latest = path.join(options.outDir, 'summary.json')
  const history = path.join(options.outDir, 'runs')
  const indexTargets = [path.join(root, 'posts-merged.jsonl'), path.join(root, 'index.html')]
  let indexWrites = 0
  let blocked = true
  const rename = fs.rename
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    const destination = String(to)
    if (blocked && (target === 'summary' ? destination === latest : path.dirname(destination) === history))
      throw new Error('fixture report write failure')
    if (indexTargets.includes(destination)) indexWrites++
    return rename(from, to)
  })
  await expect(crawlAndPublish([host], options)).rejects.toThrow('fixture report write failure')
  expect(indexWrites).toBe(2)
  const pending = path.join(path.dirname(root), '.' + path.basename(root) + '-crawl-work', 'ready.json')
  const run = JSON.parse(await fs.readFile(pending, 'utf8'))
  expect(run.publication).toBe('published')
  expect(run.finishedAt).toBeTruthy()
  blocked = false
  await crawlAndPublish([host], options)
  const original = JSON.parse(await fs.readFile(path.join(history, run.id + '.json'), 'utf8'))
  expect(original).toMatchObject({ runId: run.id, status: 'published', publication: 'published', finishedAt: run.finishedAt })
  expect(original.sites[0].fetchedThisRun).toBe(1)
  expect(indexWrites).toBe(2)
  expect(JSON.parse(await fs.readFile(latest, 'utf8')).status).toBe('unchanged')
})

test.each(['archive receipt', 'legacy history'])('recognizes an already published run from its %s', async (evidence) => {
  const options = await fixture()
  options.outDir = path.join(options.outDir, 'data')
  mockSite()
  const root = await pinArchiveRoot(options.outDir)
  const pending = path.join(path.dirname(root), '.' + path.basename(root) + '-crawl-work', 'ready.json')
  const latest = path.join(options.outDir, 'summary.json')
  const rename = fs.rename
  let checkpoints = 0
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === pending && ++checkpoints === 2)
      throw new Error('fixture checkpoint failure')
    return rename(from, to)
  })
  await expect(crawlAndPublish([host], options)).rejects.toThrow('fixture checkpoint failure')
  fault.mockRestore()
  const run = JSON.parse(await fs.readFile(pending, 'utf8'))
  expect(run.publication).toBeUndefined()
  const history = path.join(options.outDir, 'runs', run.id + '.json')
  if (evidence === 'legacy history') {
    await fs.mkdir(path.dirname(history), { recursive: true })
    await fs.writeFile(history, JSON.stringify({ runId: run.id, publication: 'published', status: 'publish-failed', finishedAt: run.startedAt }))
    await fs.rm(path.join(root, '.publication-state.json'))
  }
  // An independent deletion after publication must survive report-only recovery.
  await deleteArchivePosts(root, [{ site: host, id: post.id, contentKey: contentKey(post) }])
  await crawlAndPublish([host], options)
  expect(JSON.parse(await fs.readFile(history, 'utf8'))).toMatchObject({ status: 'published', runId: run.id })
  expect(JSON.parse(await fs.readFile(latest, 'utf8')).runId).not.toBe(run.id)
  expect(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')).toBe('')
})
