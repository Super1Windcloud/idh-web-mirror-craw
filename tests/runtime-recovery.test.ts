import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { crawlPostArchive, deleteArchivePosts, publishIncrementalArchive, recoverArchiveDeletion } from '../src/archive/archive.ts'
import { pinArchiveRoot } from '../src/incremental/incremental.ts'
import { crawlAndPublish } from '../src/incremental/incremental-run.ts'
import { ARCHIVE_LOCK_FILE, withArchiveLock } from '../src/archive/archive-lock.ts'
import { crawlSites, DEFAULT_OPTIONS } from '../src/crawler/crawler.ts'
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
      case '/api/app/comment/list': return Response.json({ code: 0, result: { data: [] } })
      case '/picture.jpg': return new Response('image', { headers: { 'content-type': 'image/jpeg' } })
      default: return Response.json({ code: 0, result: [] })
    }
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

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
  expect(measured.requests.comments).toMatchObject({ attempts: 1 })
  expect(measured.requests.media).toMatchObject({ attempts: 1 })
  expect(measured.phaseWallMs.discovery).toBeGreaterThan(0)
  expect(report!.media.bytes).toBe(5)

  const [next] = await crawlSites([host], options)
  expect(next!.media.skipped).toBe(1)
  expect(next!.performance!.requests.media).toBeUndefined()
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
