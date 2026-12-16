import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { crawlSites, DEFAULT_OPTIONS, SiteCrawler } from '../src/crawler/crawler.ts'
import { findLocalPostIds, writeIfAbsent } from '../src/incremental/incremental.ts'
import { contentKey } from '../src/posts/post-list-change.ts'

test('findLocalPostIds reads archive details and merged rows without other hosts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-'))
  try {
    const detail = path.join(root, 'authenticated', 'idh166.com', 'api', 'posts')
    await fs.mkdir(detail, { recursive: true })
    await fs.writeFile(path.join(detail, 'post_5.json'), '{"id":5}')
    await fs.mkdir(path.join(root, 'idh166.com', 'api', 'posts'), { recursive: true })
    await fs.writeFile(path.join(root, 'idh166.com', 'api', 'posts', 'post_6.json'), '{"id":6}')
    await fs.writeFile(path.join(root, 'authenticated', 'posts-merged.jsonl'), [
      JSON.stringify({ site: 'idh166.com', id: 8 }),
      JSON.stringify({ site: 'yq141.com', id: 9, sources: [{ site: 'yq141.com', id: 9 }, { site: 'idh166.com', id: 10 }] }),
    ].join('\n') + '\n')
    await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), `${JSON.stringify({ id: 7 })}\n`)
    const ids = await findLocalPostIds(root, 'IDH166.com')
    expect([...ids].sort((a, b) => a - b)).toEqual([5, 6, 7, 8, 10])
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

test('incremental crawl prints listed posts that already have a local deletion record', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-deleted-'))
  const urls: string[] = []
  const logs: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    urls.push(`${url.pathname}${url.search}`)
    const page = url.searchParams.get('page')
    let body: unknown = { code: 0, result: {} }
    if (url.pathname.endsWith('/topic/classList') || url.pathname.endsWith('/topic/hot'))
      body = { code: 0, result: [] }
    else if (url.pathname.endsWith('/post/lastPostNew'))
      body = { code: 0, result: { data: page === '1' ? [{ id: 5 }, { id: 6 }] : [] } }
    else if (url.pathname.endsWith('/post/detail'))
      body = { code: 0, result: { id: Number(url.searchParams.get('id')), title: 'kept', content: 'body' } }
    else if (url.pathname.endsWith('/comment/list'))
      body = { code: 0, result: { data: [] } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), `${JSON.stringify({ site: 'idh166.com', id: 5, deletedAt: '2026-12-04T00:00:00.000Z' })}\n`)
    const crawler = new SiteCrawler('idh166.com', {
      ...DEFAULT_OPTIONS,
      outDir: root,
      incremental: true,
      downloadMedia: false,
      minIntervalMs: 0,
      concurrency: 1,
      maxListPages: 5,
      log: message => logs.push(message),
    })
    await crawler.run()
    expect(logs).toContain('[idh166.com] 帖子 5 在本地删除记录中，已跳过')
    expect(logs.join('\n')).not.toContain('帖子 6 在本地删除记录中')
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=5'))).toBe(false)
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=6'))).toBe(true)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('incremental crawl refetches a local post when listed content changed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-changed-'))
  const detailDir = path.join(root, 'idh166.com', 'api', 'posts')
  const urls: string[] = []
  const logs: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    urls.push(`${url.pathname}${url.search}`)
    const page = url.searchParams.get('page')
    let body: unknown = { code: 0, result: {} }
    if (url.pathname.endsWith('/topic/classList') || url.pathname.endsWith('/topic/hot'))
      body = { code: 0, result: [] }
    else if (url.pathname.endsWith('/post/lastPostNew')) {
      body = {
        code: 0,
        result: {
          data: page === '1'
            ? [
                { id: 5, content: 'deleted-new' },
                { id: 6, content: 'same' },
                { id: 7, content: 'new-body', media: ['/api/resource/image/new.jpg'] },
              ]
            : [],
        },
      }
    }
    else if (url.pathname.endsWith('/post/detail'))
      body = { code: 0, result: { id: Number(url.searchParams.get('id')), title: 'title', content: 'new-body', media: ['/api/resource/image/new.jpg'], status: 0, isPrivate: 0 } }
    else if (url.pathname.endsWith('/comment/list'))
      body = { code: 0, result: { data: [] } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    await fs.mkdir(detailDir, { recursive: true })
    await fs.writeFile(path.join(detailDir, 'post_6.json'), JSON.stringify({ result: { id: 6, content: 'same', media: [] } }))
    await fs.writeFile(path.join(detailDir, 'post_7.json'), JSON.stringify({ result: { id: 7, content: 'old-body', media: ['/api/resource/image/old.jpg'] } }))
    await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), `${JSON.stringify({ site: 'idh166.com', id: 5, deletedAt: '2026-12-04T00:00:00.000Z' })}\n`)
    const crawler = new SiteCrawler('idh166.com', {
      ...DEFAULT_OPTIONS,
      outDir: root,
      incremental: true,
      downloadMedia: false,
      minIntervalMs: 0,
      concurrency: 1,
      maxListPages: 5,
      log: message => logs.push(message),
    })
    await crawler.run()
    expect(logs).toContain('[idh166.com] 帖子 5 在本地删除记录中，已跳过')
    expect(logs).toContain('[idh166.com] 帖子 7 内容已变化（content、media），作为新帖归档')
    expect(logs.join('\n')).not.toContain('帖子 6 内容已变化')
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=5'))).toBe(false)
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=6'))).toBe(false)
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=7'))).toBe(true)
    expect(await fs.readFile(path.join(detailDir, 'post_7.json'), 'utf8')).toContain('old-body')
    expect(await fs.readFile(path.join(detailDir, 'post_6.json'), 'utf8')).toContain('same')
    const version = (await fs.readdir(detailDir)).find(name => /^post_7_[0-9a-f]{16}\.json$/.test(name))
    expect(version).toBeTruthy()
    expect(await fs.readFile(path.join(detailDir, version ?? ''), 'utf8')).toContain('new-body')
    await expect(fs.access(path.join(root, 'refresh-posts.jsonl'))).rejects.toThrow()
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('incremental crawl keeps a deleted id when its fields differ and skips the same fields', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-deleted-content-'))
  const detailDir = path.join(root, 'idh166.com', 'api', 'posts')
  const oldPost = { id: 8, content: 'old-body', media: [] as string[] }
  const urls: string[] = []
  const logs: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    urls.push(`${url.pathname}${url.search}`)
    const page = url.searchParams.get('page')
    const id = Number(url.searchParams.get('id'))
    let body: unknown = { code: 0, result: {} }
    if (url.pathname.endsWith('/topic/classList') || url.pathname.endsWith('/topic/hot'))
      body = { code: 0, result: [] }
    else if (url.pathname.endsWith('/post/lastPostNew')) {
      body = {
        code: 0,
        result: {
          data: page === '1'
            ? [
                { id: 5, content: 'new-body', media: [] },
                { id: 8, content: 'old-body', media: [] },
              ]
            : [],
        },
      }
    }
    else if (url.pathname.endsWith('/post/detail'))
      body = { code: 0, result: { id, title: 'title', content: 'new-body', media: [], status: 0, isPrivate: 0 } }
    else if (url.pathname.endsWith('/comment/list'))
      body = { code: 0, result: { data: [] } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    await fs.mkdir(detailDir, { recursive: true })
    await fs.mkdir(path.dirname(path.join(root, 'idh166.com', 'posts.jsonl')), { recursive: true })
    await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), `${JSON.stringify({ id: 5, content: 'old-body', media: [] })}\n`)
    await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), [
      JSON.stringify({ site: 'idh166.com', id: 5, deletedAt: '2026-12-04T00:00:00.000Z' }),
      JSON.stringify({ site: 'idh166.com', id: 8, contentKey: contentKey(oldPost), deletedAt: '2026-12-04T00:00:00.000Z' }),
    ].join('\n') + '\n')
    const crawler = new SiteCrawler('idh166.com', {
      ...DEFAULT_OPTIONS,
      outDir: root,
      incremental: true,
      downloadMedia: false,
      minIntervalMs: 0,
      concurrency: 1,
      maxListPages: 5,
      log: message => logs.push(message),
    })
    await crawler.run()
    expect(logs).toContain('[idh166.com] 帖子 8 在本地删除记录中，已跳过')
    expect(logs).toContain('[idh166.com] 帖子 5 内容已变化（content），作为新帖归档')
    expect(logs.join('\n')).not.toContain('帖子 5 在本地删除记录中')
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=8'))).toBe(false)
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=5'))).toBe(true)
    expect(await fs.readFile(path.join(root, 'idh166.com', 'posts.jsonl'), 'utf8')).toContain('old-body')
    const names = await fs.readdir(detailDir)
    expect(names.some(name => /^post_5_[0-9a-f]{16}\.json$/.test(name))).toBe(true)
    expect(names.includes('post_5.json')).toBe(false)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('writeIfAbsent creates a missing file and leaves an existing file unchanged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-write-'))
  try {
    const file = path.join(root, 'nested', 'post.json')
    expect(await writeIfAbsent(file, 'first')).toBe(true)
    expect(await writeIfAbsent(file, 'second')).toBe(false)
    expect(await fs.readFile(file, 'utf8')).toBe('first')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('a failed list page does not hide the following page', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-page-error-'))
  const urls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    urls.push(`${url.pathname}${url.search}`)
    const page = url.searchParams.get('page')
    if (url.pathname.endsWith('/post/lastPostNew') && page === '2')
      throw new Error('list down')
    let body: unknown = { code: 0, result: {} }
    if (url.pathname.endsWith('/topic/classList') || url.pathname.endsWith('/topic/hot'))
      body = { code: 0, result: [] }
    else if (url.pathname.endsWith('/post/lastPostNew'))
      body = { code: 0, result: { data: page === '1' ? [{ id: 1 }] : page === '3' ? [{ id: 3 }] : [] } }
    else if (url.pathname.endsWith('/post/detail'))
      body = { code: 0, result: { id: Number(url.searchParams.get('id')), title: 'title', content: 'body', status: 0, isPrivate: 0 } }
    else if (url.pathname.endsWith('/comment/list'))
      body = { code: 0, result: { data: [] } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    const crawler = new SiteCrawler('idh166.com', {
      ...DEFAULT_OPTIONS,
      outDir: root,
      incremental: true,
      downloadMedia: false,
      minIntervalMs: 0,
      retries: 0,
      concurrency: 1,
      maxListPages: 5,
      log: () => {},
    })
    await crawler.run()
    expect(urls.some(url => url.includes('/post/detail') && url.includes('id=3'))).toBe(true)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('runPostImages keeps local versions and does not refetch them', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-local-versions-'))
  const detailDir = path.join(root, 'idh166.com', 'api', 'posts')
  const current = { id: 3, title: 'local', content: 'local body', status: 0, isPrivate: 0, media: [] as string[] }
  const older = { id: 4, title: 'old', content: 'old body', status: 0, isPrivate: 0, media: [] as string[] }
  const newer = { id: 4, title: 'new', content: 'new body', status: 0, isPrivate: 0, media: [] as string[] }
  const newerKey = contentKey(newer)
  const mismatched = { id: 9, title: 'bad', content: 'bad body', status: 0, isPrivate: 0, media: [] as string[] }
  const privatePost = { id: 6, title: 'hidden', content: 'hidden body', status: 1, isPrivate: 0, media: [] as string[] }
  const urls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    urls.push(`${url.pathname}${url.search}`)
    if (url.pathname.endsWith('/post/detail'))
      throw new Error('detail should stay unread')
    let body: unknown = { code: 0, result: [] }
    if (url.pathname.endsWith('/post/lastPostNew'))
      body = { code: 0, result: { data: [] } }
    if (url.pathname.endsWith('/post/hotPost'))
      body = { code: 0, hotPost: [] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    await fs.mkdir(detailDir, { recursive: true })
    const currentFile = path.join(detailDir, 'post_3.json')
    const olderFile = path.join(detailDir, 'post_4.json')
    const newerFile = path.join(detailDir, `post_4_${newerKey}.json`)
    await fs.writeFile(currentFile, JSON.stringify({ result: current }))
    await fs.writeFile(olderFile, JSON.stringify({ result: older }))
    await fs.writeFile(newerFile, JSON.stringify({ result: newer }))
    await fs.writeFile(path.join(detailDir, 'post_9_aaaaaaaaaaaaaaaa.json'), JSON.stringify({ result: mismatched }))
    await fs.writeFile(path.join(detailDir, 'post_6.json'), JSON.stringify({ result: privatePost }))
    await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), `${JSON.stringify({ id: 3, title: 'jsonl', content: 'jsonl body', status: 0, isPrivate: 0 })}\n`)
    await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), `${JSON.stringify({ site: 'idh166.com', id: 4, contentKey: newerKey, deletedAt: '2026-12-04T00:00:00.000Z' })}\n`)
    const before = {
      current: await fs.readFile(currentFile),
      older: await fs.readFile(olderFile),
      newer: await fs.readFile(newerFile),
    }
    const crawler = new SiteCrawler('idh166.com', {
      ...DEFAULT_OPTIONS,
      outDir: root,
      refresh: true,
      downloadMedia: false,
      minIntervalMs: 0,
      concurrency: 1,
      maxListPages: 3,
      log: () => {},
    })
    const posts = await crawler.runPostImages()
    expect(urls.some(url => url.includes('/post/detail'))).toBe(false)
    expect(posts.map(post => `${post.id}:${post.content}`).sort()).toEqual(['3:local body', '4:old body'])
    expect(await fs.readFile(currentFile)).toEqual(before.current)
    expect(await fs.readFile(olderFile)).toEqual(before.older)
    expect(await fs.readFile(newerFile)).toEqual(before.newer)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('incremental crawl replaces an empty media file and leaves a real file alone', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-empty-media-'))
  const mediaDir = path.join(root, 'idh166.com', 'media', 'api', 'resource', 'image')
  const emptyFile = path.join(mediaDir, 'empty.jpg')
  const keepFile = path.join(mediaDir, 'keep.jpg')
  const urls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    urls.push(url.pathname)
    if (url.pathname.endsWith('/empty.jpg'))
      return new Response('NEW', { status: 200, headers: { 'content-type': 'image/jpeg' } })
    if (url.pathname.endsWith('/keep.jpg'))
      throw new Error('non-empty media was downloaded again')
    let body: unknown = { code: 0, result: {} }
    if (url.pathname.endsWith('/topic/classList') || url.pathname.endsWith('/topic/hot'))
      body = { code: 0, result: [] }
    else if (url.pathname.endsWith('/post/lastPostNew'))
      body = { code: 0, result: { data: [] } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    await fs.mkdir(mediaDir, { recursive: true })
    await fs.writeFile(emptyFile, '')
    await fs.writeFile(keepFile, 'KEEP')
    await fs.mkdir(path.join(root, 'idh166.com'), { recursive: true })
    await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), `${JSON.stringify({
      id: 1,
      content: 'body',
      media: ['/api/resource/image/empty.jpg', '/api/resource/image/keep.jpg'],
      status: 0,
      isPrivate: 0,
    })}\n`)
    const crawler = new SiteCrawler('idh166.com', {
      ...DEFAULT_OPTIONS,
      outDir: root,
      incremental: true,
      downloadMedia: true,
      minIntervalMs: 0,
      concurrency: 1,
      maxListPages: 3,
      log: () => {},
    })
    await crawler.run()
    expect(await fs.readFile(emptyFile, 'utf8')).toBe('NEW')
    expect(await fs.readFile(keepFile, 'utf8')).toBe('KEEP')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('crawlSites writes the summary and continues after one site fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crawl-sites-partial-'))
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    if (url.hostname === 'a.example')
      return new Response(JSON.stringify({ code: 401, msg: 'no' }), { status: 200, headers: { 'content-type': 'application/json' } })
    let body: unknown = { code: 0, result: {} }
    if (url.pathname.endsWith('/topic/classList') || url.pathname.endsWith('/topic/hot') || url.pathname.endsWith('/post/lastPostNew'))
      body = { code: 0, result: url.pathname.endsWith('/post/lastPostNew') ? { data: [] } : [] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  try {
    const logs: string[] = []
    await expect(crawlSites(['a.example', 'b.example'], {
      ...DEFAULT_OPTIONS,
      outDir: root,
      incremental: true,
      downloadMedia: false,
      minIntervalMs: 0,
      concurrency: 1,
      maxListPages: 2,
      siteAuthTokens: new Map([['a.example', 'token-a']]),
      log: message => logs.push(message),
    })).rejects.toThrow('[a.example]')
    const summary = JSON.parse(await fs.readFile(path.join(root, 'summary.json'), 'utf8')) as { sites: Array<{ site: string }> }
    expect(summary.sites.map(site => site.site)).toEqual(['b.example'])
    expect(logs.some(line => line.includes('[a.example]'))).toBe(true)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
