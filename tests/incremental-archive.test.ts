import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { publishIncrementalArchive } from '../src/archive.ts'
import type { CrawlOptions } from '../src/crawler.ts'
import { incrementalSiteDir } from '../src/incremental.ts'
import { contentKey } from '../src/post-list-change.ts'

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
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
