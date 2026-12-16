import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { publishIncrementalArchive } from '../src/archive/archive.ts'
import type { CrawlOptions } from '../src/crawler/crawler.ts'
import { incrementalSiteDir } from '../src/incremental/incremental.ts'
import { contentKey } from '../src/posts/post-list-change.ts'
import { runScheduledAudit } from '../src/schedule/schedule-deleted-content-key.ts'

function embeddedPosts(html: string): unknown {
  const marker = 'id="post-data">'
  const open = html.indexOf(marker)
  return JSON.parse(html.slice(open + marker.length, html.indexOf('</script>', open)))
}

test('incremental crawl writes into the existing archive directory', () => {
  const root = path.join(os.tmpdir(), 'incremental-site-dir')
  expect(incrementalSiteDir(root, 'idh166.com', false)).toBe(path.resolve(root, 'idh166.com'))
})

test('publishIncrementalArchive adds new posts to index.html and leaves existing files untouched', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-archive-'))
  const archive = path.join(root, 'authenticated')
  const keepImage = path.join(archive, 'idh166.com', 'media', 'keep.jpg')
  const existingDetail = path.join(archive, 'idh166.com', 'api', 'posts', 'post_2.json')
  try {
    await fs.mkdir(path.dirname(keepImage), { recursive: true })
    await fs.mkdir(path.dirname(existingDetail), { recursive: true })
    await fs.writeFile(keepImage, 'KEEP')
    await fs.writeFile(existingDetail, 'ORIGINAL')
    await fs.writeFile(path.join(archive, 'index.html'), 'old page')
    await fs.writeFile(path.join(archive, 'posts-merged.jsonl'), `${JSON.stringify({
      site: 'idh166.com',
      id: 2,
      createTime: '2026-12-02 11:00:00',
      title: 'kept',
      content: 'kept body',
      images: [{ url: 'https://idh166.com/keep.jpg', path: 'idh166.com/media/keep.jpg' }],
    })}\n`)
    const freshImage = path.join(archive, 'idh166.com', 'media', 'api', 'resource', 'image', 'new.jpg')
    await fs.mkdir(path.dirname(freshImage), { recursive: true })
    await fs.writeFile(freshImage, 'NEW')
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', 'post_3.json'), JSON.stringify({
      code: 0,
      result: {
        id: 3,
        title: 'fresh',
        content: 'fresh body',
        createTime: '2026-12-04 09:00:00',
        media: ['/api/resource/image/new.jpg'],
        status: 0,
        isPrivate: 0,
      },
    }))
    const outsideImage = path.join(root, 'idh166.com', 'media', 'api', 'resource', 'image', 'four.jpg')
    await fs.mkdir(path.dirname(outsideImage), { recursive: true })
    await fs.writeFile(outsideImage, 'FOUR')
    await fs.mkdir(path.join(root, 'idh166.com', 'api', 'posts'), { recursive: true })
    await fs.writeFile(path.join(root, 'idh166.com', 'api', 'posts', 'post_4.json'), JSON.stringify({
      result: {
        id: 4,
        title: 'outside',
        content: 'outside body',
        createTime: '2026-12-04 10:00:00',
        media: ['/api/resource/image/four.jpg'],
      },
    }))
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', 'post_5.json'), JSON.stringify({
      result: { id: 5, title: 'gone', content: 'deleted body', createTime: '2026-12-04 11:00:00', media: [] },
    }))
    await fs.writeFile(path.join(archive, 'deleted-posts.jsonl'), `${JSON.stringify({ site: 'idh166.com', id: 5, deletedAt: '2026-12-04T00:00:00.000Z' })}\n`)
    expect(incrementalSiteDir(root, 'idh166.com', true)).toBe(path.join(archive, 'idh166.com'))

    const options = { outDir: root, log: () => {} } as CrawlOptions
    await publishIncrementalArchive(['idh166.com'], options)

    expect(await fs.readFile(existingDetail, 'utf8')).toBe('ORIGINAL')
    expect(await fs.readFile(keepImage, 'utf8')).toBe('KEEP')
    const merged = await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')
    expect(merged).toContain('"id":2')
    expect(merged).toContain('"id":3')
    expect(merged).toContain('"id":4')
    expect(merged).not.toContain('"id":5')
    const html = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
    expect(embeddedPosts(html)).toEqual(merged.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)))
    expect(html).toContain('"id":3')
    expect(html).toContain('"id":4')
    expect(html).toContain('idh166.com/media/api/resource/image/new.jpg')
    expect(html).toContain('idh166.com/media/api/resource/image/four.jpg')
    expect(html).not.toContain('"id":5')
    expect(await fs.readFile(path.join(archive, 'idh166.com', 'api', 'posts', 'post_4.json'), 'utf8')).toContain('"id":4')
    expect(await fs.readFile(path.join(archive, 'idh166.com', 'media', 'api', 'resource', 'image', 'four.jpg'), 'utf8')).toBe('FOUR')
    expect(await fs.readFile(outsideImage, 'utf8')).toBe('FOUR')

    const mergedAgain = merged
    const htmlAgain = html
    await publishIncrementalArchive(['idh166.com'], options)
    expect(await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')).toBe(mergedAgain)
    expect(await fs.readFile(path.join(archive, 'index.html'), 'utf8')).toBe(htmlAgain)

    const rewritten = { id: 2, title: 'kept', content: 'rewritten body', createTime: '2026-12-08 12:00:00', media: ['/api/resource/image/new.jpg'], status: 0, isPrivate: 0 }
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', `post_2_${contentKey(rewritten)}.json`), JSON.stringify({ result: rewritten }))
    const revived = { id: 5, title: 'again', content: 'revived body', createTime: '2026-12-08 13:00:00', media: [], status: 0, isPrivate: 0 }
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', `post_5_${contentKey(revived)}.json`), JSON.stringify({ result: revived }))
    await publishIncrementalArchive(['idh166.com'], options)
    const refreshed = await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')
    expect(refreshed).toContain('rewritten body')
    expect(refreshed).toContain('kept body')
    expect(refreshed).toContain('revived body')
    expect(refreshed).not.toContain('deleted body')
    expect(await fs.readFile(existingDetail, 'utf8')).toBe('ORIGINAL')
    const revisedHtml = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
    expect(revisedHtml).toContain('rewritten body')
    expect(revisedHtml).toContain('kept body')
    expect(revisedHtml).toContain('revived body')
    expect(embeddedPosts(revisedHtml)).toEqual(refreshed.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)))
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('publishIncrementalArchive stores one grouped row in both files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-group-'))
  const archive = path.join(root, 'authenticated')
  const shared = '同一篇正文'.repeat(40)
  const base = {
    phone: '13000000000',
    name: '甲',
    age: 27,
    household: '350',
    service: '同项',
    title: 'title',
    status: 0,
    isPrivate: 0,
    postTop: 0,
    topicInfo: { topicName: '测试' },
    media: [] as string[],
  }
  try {
    await fs.mkdir(path.join(archive, 'idh166.com', 'api', 'posts'), { recursive: true })
    await fs.mkdir(path.join(archive, 'yq141.com', 'api', 'posts'), { recursive: true })
    await fs.writeFile(path.join(archive, 'index.html'), 'old page')
    await fs.writeFile(path.join(archive, 'posts-merged.jsonl'), '')
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', 'post_11.json'), JSON.stringify({
      result: { ...base, id: 11, content: `${shared}\n电话 1`, createTime: '2026-12-01 00:00:00' },
    }))
    await fs.writeFile(path.join(archive, 'yq141.com', 'api', 'posts', 'post_12.json'), JSON.stringify({
      result: { ...base, id: 12, content: `${shared}\n电报 1`, createTime: '2026-12-07 00:00:00' },
    }))
    await publishIncrementalArchive(['idh166.com', 'yq141.com'], { outDir: root, log: () => {} } as CrawlOptions)
    const lines = (await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    expect(lines).toHaveLength(1)
    const group = JSON.parse(lines[0] ?? '{}') as { site: string; id: number; sources: Array<{ site: string; id: number }> }
    expect(group.site).toBe('idh166.com')
    expect(group.id).toBe(11)
    expect(group.sources.map(source => `${source.site}#${source.id}`)).toEqual(['idh166.com#11', 'yq141.com#12'])
    const html = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
    expect(embeddedPosts(html)).toEqual([group])
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('publishIncrementalArchive rewrites index.html when it no longer matches the merged posts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-heal-'))
  const archive = path.join(root, 'authenticated')
  const post = { id: 3, title: 'fresh', content: 'fresh body', createTime: '2026-12-04 09:00:00', media: [] as string[], status: 0, isPrivate: 0 }
  const key = contentKey(post)
  try {
    await fs.mkdir(path.join(archive, 'idh166.com', 'api', 'posts'), { recursive: true })
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', 'post_3.json'), JSON.stringify({ result: post }))
    await fs.writeFile(path.join(archive, 'posts-merged.jsonl'), `${JSON.stringify({
      site: 'idh166.com',
      id: 3,
      createTime: post.createTime,
      title: post.title,
      content: post.content,
      images: [],
      sources: [{ site: 'idh166.com', id: 3, contentKey: key }],
    })}\n`)
    await fs.writeFile(path.join(archive, 'index.html'), 'stale page')
    await publishIncrementalArchive(['idh166.com'], { outDir: root, log: () => {} } as CrawlOptions)
    const html = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
    expect(html).toContain('id="post-data"')
    expect(html).toContain('fresh body')
    expect(embeddedPosts(html)).toEqual((await fs.readFile(path.join(archive, 'posts-merged.jsonl'), 'utf8')).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)))
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test.each(['idh166.com', 'yq141.com', 'scheduled'])('%s removes its deleted source and preserves the other source and image', async (mode) => {
  const deletedSite = mode === 'scheduled' ? 'idh166.com' : mode
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-deleted-source-'))
  const mergedPath = path.join(root, 'posts-merged.jsonl')
  const sites = ['idh166.com', 'yq141.com']
  const shared = 'A shared cross-site post with equivalent source data'
  const records = sites.map((site, i) => {
    const file = `image-${i}.jpg`
    const post = { id: i + 1, title: 'shared title', content: shared, media: [`/${file}`] }
    return { site, id: post.id, post, file, contentKey: contentKey(post) }
  })
  try {
    for (const { site, id, post, file } of records) {
      const detailDir = path.join(root, site, 'api', 'posts')
      const mediaDir = path.join(root, site, 'media')
      await fs.mkdir(detailDir, { recursive: true })
      await fs.mkdir(mediaDir, { recursive: true })
      await fs.writeFile(path.join(detailDir, `post_${id}.json`), JSON.stringify({ result: post }))
      await fs.writeFile(path.join(mediaDir, file), file)
    }
    const options = { outDir: root, log: () => {} } as CrawlOptions
    await publishIncrementalArchive(sites, options)
    const before = JSON.parse((await fs.readFile(mergedPath, 'utf8')).trim())
    expect(before.sources).toHaveLength(2)
    expect(before.images).toHaveLength(2)
    const removed = records.find(record => record.site === deletedSite)!
    const survivor = records.find(record => record.site !== deletedSite)!
    await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), JSON.stringify({
      site: removed.site, id: removed.id, contentKey: removed.contentKey, deletedAt: new Date().toISOString(),
    }) + '\n')

    const survivorFile = path.join(root, survivor.site, 'api', 'posts', `post_${survivor.id}.json`)
    const saved = await fs.readFile(survivorFile)
    const htmlPath = path.join(root, 'index.html')
    const originalHTML = await fs.readFile(htmlPath, 'utf8')
    await fs.unlink(survivorFile)
    const repair = () => mode === 'scheduled' ? runScheduledAudit(root) : publishIncrementalArchive([deletedSite], options)
    await expect(repair()).rejects.toThrow('未删除')
    expect(JSON.parse((await fs.readFile(mergedPath, 'utf8')).trim())).toEqual(before)
    expect(await fs.readFile(htmlPath, 'utf8')).toBe(originalHTML)
    await fs.writeFile(survivorFile, saved)

    const result = await repair()
    if (mode === 'scheduled') {
      expect(result).toMatchObject({ repaired: 1 })
      expect(await runScheduledAudit(root)).toMatchObject({ repaired: 0 })
    }
    const after = JSON.parse((await fs.readFile(mergedPath, 'utf8')).trim())
    expect(after.sources).toEqual([{ site: survivor.site, id: survivor.id, contentKey: survivor.contentKey }])
    expect(after.site).toBe(survivor.site)
    expect(after.images.map((image: { path: string }) => image.path)).toEqual([`${survivor.site}/media/${survivor.file}`])
    expect(embeddedPosts(await fs.readFile(htmlPath, 'utf8'))).toEqual([after])
    expect(await publishIncrementalArchive([deletedSite], options)).toBe('unchanged')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('publishIncrementalArchive still writes a group when one image file is missing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-missing-image-'))
  const archive = path.join(root, 'authenticated')
  const shared = '同一篇正文'.repeat(40)
  const base = {
    phone: '13000000000',
    name: '甲',
    age: 27,
    household: '350',
    service: '同项',
    title: 'title',
    status: 0,
    isPrivate: 0,
    postTop: 0,
    topicInfo: { topicName: '测试' },
    media: [] as string[],
  }
  const left = { ...base, id: 11, content: shared, createTime: '2026-12-01 00:00:00' }
  const right = { ...base, id: 12, content: shared, createTime: '2026-12-07 00:00:00' }
  try {
    await fs.mkdir(path.join(archive, 'idh166.com', 'api', 'posts'), { recursive: true })
    await fs.mkdir(path.join(archive, 'yq141.com', 'api', 'posts'), { recursive: true })
    await fs.writeFile(path.join(archive, 'idh166.com', 'api', 'posts', 'post_11.json'), JSON.stringify({ result: left }))
    await fs.writeFile(path.join(archive, 'yq141.com', 'api', 'posts', 'post_12.json'), JSON.stringify({ result: right }))
    await fs.writeFile(path.join(archive, 'posts-merged.jsonl'), [
      JSON.stringify({
        site: 'idh166.com',
        id: 11,
        createTime: left.createTime,
        title: 'title',
        content: shared,
        images: [{ url: 'https://idh166.com/gone.jpg', path: 'idh166.com/media/gone.jpg' }],
        sources: [{ site: 'idh166.com', id: 11, contentKey: contentKey(left) }],
      }),
      JSON.stringify({
        site: 'yq141.com',
        id: 12,
        createTime: right.createTime,
        title: 'title',
        content: shared,
        images: [],
        sources: [{ site: 'yq141.com', id: 12, contentKey: contentKey(right) }],
      }),
    ].join('\n') + '\n')
    await fs.writeFile(path.join(archive, 'index.html'), 'stale page')
    await publishIncrementalArchive(['idh166.com', 'yq141.com'], { outDir: root, log: () => {} } as CrawlOptions)
    const html = await fs.readFile(path.join(archive, 'index.html'), 'utf8')
    expect(html).toContain('idh166.com/media/gone.jpg')
    expect(embeddedPosts(html)).toHaveLength(1)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
