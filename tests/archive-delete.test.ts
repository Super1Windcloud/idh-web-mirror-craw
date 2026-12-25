import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { archiveBuilderStamp, ArchiveBuilderStaleError } from '../src/archive/archive-builder-stamp.ts'
import { deleteArchivePosts, publishIncrementalArchive } from '../src/archive/archive.ts'
import { startArchiveServer } from '../src/archive/archive-server.ts'
import { cleanupDeleted } from '../src/archive/cleanup-deleted.ts'
import { runScheduledAudit } from '../src/schedule/schedule-deleted-content-key.ts'
import { crawlWorkDir } from '../src/crawler/staged-files.ts'
import type { CrawlOptions } from '../src/crawler/crawler.ts'
import { readDeletedPostKeys, recordDeletedPosts } from '../src/posts/deleted-posts.ts'
import { contentKey } from '../src/posts/post-list-change.ts'

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-delete-'))
  const shared = path.join('idh166.com', 'media', 'shared.jpg')
  const only = path.join('idh166.com', 'media', 'only.jpg')
  await fs.mkdir(path.dirname(path.join(root, shared)), { recursive: true })
  await fs.mkdir(path.join(root, 'idh166.com', 'api', 'posts'), { recursive: true })
  await fs.writeFile(path.join(root, shared), 'shared')
  await fs.writeFile(path.join(root, only), 'only')
  await fs.writeFile(path.join(root, 'idh166.com', 'api', 'posts', 'post_1.json'), JSON.stringify({
    code: 0,
    result: { id: 1, media: ['/api/resource/image/only.jpg'] },
  }))
  await fs.writeFile(path.join(root, 'idh166.com', 'api', 'posts', 'post_2.json'), JSON.stringify({
    code: 0,
    result: { id: 2, media: ['/api/resource/image/shared.jpg'] },
  }))
  const posts = [
    { site: 'idh166.com', id: 1, createTime: '2026-12-02 10:00:00', title: 'one', content: 'unique body', images: [{ url: 'https://idh166.com/only.jpg', path: only }] },
    { site: 'idh166.com', id: 2, createTime: '2026-12-02 11:00:00', title: 'two', content: 'kept body', images: [{ url: 'https://idh166.com/shared.jpg', path: shared }] },
  ]
  await fs.writeFile(root + path.sep + 'posts-merged.jsonl', posts.map(post => JSON.stringify(post)).join('\n') + '\n')
  await fs.writeFile(path.join(root, 'idh166.com', 'media-manifest.jsonl'), [
    JSON.stringify({ url: 'https://idh166.com/only.jpg', path: 'media/only.jpg', sourceId: 1 }),
    JSON.stringify({ url: 'https://idh166.com/shared.jpg', path: 'media/shared.jpg', sourceId: 2 }),
  ].join('\n') + '\n')
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  return root
}

test('a broken favorites file does not hide a committed deletion', async () => {
  const root = await fixture()
  const server = await startArchiveServer(root)
  try {
    const sources = [{ site: 'idh166.com', id: 1 }]
    await fs.writeFile(path.join(root, 'favorites.jsonl'), 'invalid json')
    const response = await fetch(server.url + '/archive/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sources }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ removed: sources, favoriteError: { logged: true } })
    expect(JSON.parse(await fs.readFile(path.join(root, 'archive-error.log'), 'utf8'))).toMatchObject({ phase: 'favorites', sources })
    expect(await fs.readFile(path.join(root, 'favorites.jsonl'), 'utf8')).toBe('invalid json')
    expect(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')).not.toContain('unique body')
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test.each(['interactive', 'scheduled'])('%s deletion removes only the old version media and its manifest entries', async mode => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'version-media-'))
  const site = 'fixture.example'
  const dir = path.join(root, site)
  const media = path.join(dir, 'media')
  const details = path.join(dir, 'api', 'posts')
  const old = { id: 7, content: 'old', media: ['/old.jpg', '/legacy.jpg', '/shared.jpg'] }
  const live = { id: 7, content: 'new', media: ['/new.jpg', '/shared.jpg'] }
  const source = { site, id: 7, contentKey: contentKey(old) }
  const manifest = path.join(dir, 'media-manifest.jsonl')
  try {
    await fs.mkdir(media, { recursive: true })
    await fs.mkdir(details, { recursive: true })
    const rows = []
    for (const post of [old, live]) {
      for (const url of post.media) {
        await fs.writeFile(path.join(media, url.slice(1)), 'image')
        rows.push(JSON.stringify({ sourceId: 7, kind: 'image', path: 'media' + url, url,
          contentKey: url === '/legacy.jpg' ? undefined : contentKey(post) }))
      }
    }
    await fs.writeFile(manifest, rows.join('\n') + '\n')
    await fs.writeFile(path.join(details, 'post_7_' + contentKey(live) + '.json'), JSON.stringify({ result: live }))
    const original = path.join(details, 'post_7.json')
    if (mode === 'interactive') await fs.writeFile(original, JSON.stringify({ result: old }))
    await publishIncrementalArchive([site], { outDir: root, archiveRoot: root, log: () => {} } as CrawlOptions)
    if (mode === 'interactive') await deleteArchivePosts(root, [source])
    else {
      await fs.writeFile(original, JSON.stringify({ result: old }))
      await recordDeletedPosts(root, [source])
      await runScheduledAudit(root)
    }
    expect((await fs.readdir(media)).sort()).toEqual(['new.jpg', 'shared.jpg'])
    expect(await fs.readFile(manifest, 'utf8')).toBe(rows.slice(3).join('\n') + '\n')
    await expect(fs.access(original)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await cleanupDeleted(root, false)).toMatchObject({ mediaFiles: 0, manifestRows: 0 })
  }
  finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('scheduled sweep clears untracked images and stale manifest rows, preserving cache and index references', async () => {
  const root = await fixture()
  const dir = path.join(root, 'idh166.com')
  const media = path.join(dir, 'media')
  const manifest = path.join(dir, 'media-manifest.jsonl')
  try {
    await deleteArchivePosts(root, [{ site: 'idh166.com', id: 1 }])
    await fs.mkdir(path.join(media, 'nested'))
    await fs.writeFile(path.join(media, 'nested', 'gone.jpeg_public'), 'gone')
    await fs.writeFile(path.join(media, 'cached.png'), 'cached')
    await fs.writeFile(path.join(media, 'keep.txt'), 'not a download')
    await fs.writeFile(path.join(dir, 'api', 'list_lastPostNew_p1.json'), JSON.stringify({ result: { data: [{ id: 9, media: ['/cached.png'] }] } }))
    await fs.appendFile(manifest, '{"kind":"image","sourceId":2,"path":"media/missing.jpg","url":"/missing.jpg"}\n')
    expect(await cleanupDeleted(root, false)).toMatchObject({ orphanFiles: 1, staleManifestRows: 1 })
    expect(await fs.readFile(path.join(media, 'nested', 'gone.jpeg_public'), 'utf8')).toBe('gone')
    await runScheduledAudit(root)
    expect(await fs.readdir(path.join(media, 'nested'))).toEqual([])
    expect((await fs.readdir(media)).sort()).toEqual(['cached.png', 'keep.txt', 'nested', 'shared.jpg'])
    expect(await fs.readFile(manifest, 'utf8')).not.toContain('missing.jpg')
    expect(await cleanupDeleted(root, true)).toMatchObject({ mediaFiles: 0, manifestRows: 0 })
  }
  finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('sweep refuses an inconsistent page, a pending installation or a damaged source', async () => {
  const root = await fixture()
  const work = crawlWorkDir(root)
  const orphan = path.join(root, 'idh166.com', 'media', 'orphan.jpg')
  try {
    await fs.writeFile(orphan, 'keep until verified')
    await expect(runScheduledAudit(root)).rejects.toThrow('HTML')
    await deleteArchivePosts(root, [{ site: 'idh166.com', id: 1 }])
    const ready = path.join(work, 'ready.json')
    await fs.writeFile(ready, '{}')
    await expect(runScheduledAudit(root)).rejects.toThrow('尚未提交')
    await fs.unlink(ready)
    await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), '{"id":')
    await expect(cleanupDeleted(root, true)).rejects.toThrow('Invalid JSONL')
    expect(await fs.readFile(orphan, 'utf8')).toBe('keep until verified')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(work, { recursive: true, force: true })
  }
})

test('an interrupted manifest rewrite can resume without losing the surviving image', async () => {
  const root = await fixture()
  const manifest = path.join(root, 'idh166.com', 'media-manifest.jsonl')
  const rename = fs.rename
  try {
    await deleteArchivePosts(root, [{ site: 'idh166.com', id: 1 }])
    await fs.appendFile(manifest, '{"path":"media/missing.jpg","sourceId":2,"kind":"image"}\n')
    const fail = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === manifest) throw new Error('locked manifest')
      await rename(from, to)
    })
    try { await expect(runScheduledAudit(root)).rejects.toThrow('locked manifest') }
    finally { fail.mockRestore() }
    expect(await fs.readFile(manifest, 'utf8')).toContain('missing.jpg')
    expect((await runScheduledAudit(root)).residue.staleManifestRows).toBe(1)
    expect(await fs.readFile(path.join(root, 'idh166.com', 'media', 'shared.jpg'), 'utf8')).toBe('shared')
  }
  finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('a failed HTML commit and failed rollback report both errors and leave deletion replayable', async () => {
  const root = await fixture()
  const sources = [{ site: 'idh166.com', id: 1 }]
  const rename = fs.rename
  let mergedWrites = 0
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to === path.join(root, 'index.html')) throw new Error('index unavailable')
    if (to === path.join(root, 'posts-merged.jsonl') && ++mergedWrites > 1) throw new Error('rollback unavailable')
    return rename(from, to)
  })
  try {
    await expect(deleteArchivePosts(root, sources)).rejects.toThrow(/index unavailable.*rollback unavailable/)
    expect(mergedWrites).toBe(2)
    fault.mockRestore()
    expect(await deleteArchivePosts(root, sources)).toEqual(sources)
    await expect(fs.access(path.join(root, '.pending-deletion.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    const html = await fs.readFile(path.join(root, 'index.html'), 'utf8')
    expect(html).toContain('kept body')
    expect(html).not.toContain('unique body')
  }
  finally {
    fault.mockRestore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleteArchivePosts removes the source record, detail, private image, and page entry', async () => {
  const root = await fixture()
  try {
    const removed = await deleteArchivePosts(root, [{ site: 'idh166.com', id: 1 }])
    expect(removed).toEqual([{ site: 'idh166.com', id: 1 }])
    const merged = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
    expect(merged).not.toContain('"id":1')
    expect(merged).toContain('"id":2')
    await expect(fs.access(path.join(root, 'idh166.com', 'api', 'posts', 'post_1.json'))).rejects.toThrow()
    await expect(fs.access(path.join(root, 'idh166.com', 'media', 'only.jpg'))).rejects.toThrow()
    expect(await fs.readFile(path.join(root, 'idh166.com', 'media', 'shared.jpg'), 'utf8')).toBe('shared')
    const manifest = await fs.readFile(path.join(root, 'idh166.com', 'media-manifest.jsonl'), 'utf8')
    expect(manifest).not.toContain('"sourceId":1')
    expect(manifest).toContain('"sourceId":2')
    const html = await fs.readFile(path.join(root, 'index.html'), 'utf8')
    expect(html).not.toContain('"id":1')
    expect(html).toContain('"id":2')
    const deleted = await fs.readFile(path.join(root, 'deleted-posts.jsonl'), 'utf8')
    expect(deleted).toContain('"site":"idh166.com"')
    expect(deleted).toContain('"id":1')
    expect(deleted).not.toContain('"id":2')
    await deleteArchivePosts(root, [{ site: 'idh166.com', id: 1 }])
    const again = await fs.readFile(path.join(root, 'deleted-posts.jsonl'), 'utf8')
    expect(again.trim().split(/\r?\n/)).toHaveLength(1)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleting a post clears its video, comments and list copies while preserving shared media and unrelated IDs', async () => {
  const root = await fixture()
  const site = 'idh166.com'
  const api = path.join(root, site, 'api')
  const media = path.join(root, site, 'media')
  const post = { id: 1, content: 'private copy', video: ['/movie.mp4', '/shared.mp4'] }
  const other = { id: 2, video: ['/shared.mp4'] }
  const comments = [{ id: 22, postId: 1, img: '/reply.jpg' }, { id: 1, postId: 2, img: '/keep.jpg' }]
  const lines = path.join(root, site, 'comments.jsonl')
  const page = path.join(api, 'comments', 'post_1_p1.json')
  const list = path.join(api, 'list_topic_28_p1.json')
  try {
    await fs.mkdir(path.dirname(page))
    for (const file of ['movie.mp4', 'shared.mp4', 'reply.jpg', 'keep.jpg'])
      await fs.writeFile(path.join(media, file), file)
    for (const row of [post, other])
      await fs.writeFile(path.join(api, 'posts', 'post_' + row.id + '.json'), JSON.stringify({ result: row }))
    await fs.writeFile(lines, comments.map(row => JSON.stringify(row)).join('\n') + '\n')
    await fs.writeFile(page, JSON.stringify({ result: { data: [comments[0]] } }))
    await fs.writeFile(list, JSON.stringify({ result: { data: [post, other] } }))
    await fs.writeFile(path.join(api, 'post_hotPost.json'), JSON.stringify({ hotPost: [post] }))
    await deleteArchivePosts(root, [{ site, id: 1, contentKey: contentKey(post) }])
    expect(await fs.readFile(lines, 'utf8')).toBe(JSON.stringify(comments[1]) + '\n')
    expect(JSON.parse(await fs.readFile(list, 'utf8')).result.data).toEqual([{}, other])
    expect(JSON.parse(await fs.readFile(path.join(api, 'post_hotPost.json'), 'utf8')).hotPost).toEqual([{}])
    expect((await fs.readdir(media)).sort()).toEqual(['keep.jpg', 'shared.jpg', 'shared.mp4'])
    await expect(fs.access(page)).rejects.toMatchObject({ code: 'ENOENT' })
    const tombstones = await fs.readFile(path.join(root, 'deleted-posts.jsonl'), 'utf8')
    await fs.writeFile(list, JSON.stringify({ result: { data: [post, other] } }))
    await fs.writeFile(path.join(media, 'movie.mp4'), 'retry')
    expect(await cleanupDeleted(root, false)).toMatchObject({ videos: 1, sharedFiles: 1, listRows: 1 })
    expect(await fs.readFile(path.join(media, 'movie.mp4'), 'utf8')).toBe('retry')
    expect(await cleanupDeleted(root, true)).toMatchObject({ videos: 1, listRows: 1 })
    expect(await cleanupDeleted(root, true)).toMatchObject({ mediaFiles: 0, listRows: 0 })
    expect(await fs.readFile(path.join(root, 'deleted-posts.jsonl'), 'utf8')).toBe(tombstones)
  }
  finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('batch deletion indexes each site once per phase and preserves a normalized shared path', async () => {
  const root = await fixture()
  const detailDir = path.join(root, 'idh166.com', 'api', 'posts')
  const merged = path.join(root, 'posts-merged.jsonl')
  const posts = (await fs.readFile(merged, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const third = { ...posts[0], id: 3, content: 'another independent post', images: [...posts[1].images] }
  posts[1].images[0].path = 'idh166.com/media/sub/../shared.jpg'
  await fs.writeFile(merged, [...posts, third].map(row => JSON.stringify(row)).join('\n') + '\n')
  await fs.writeFile(path.join(detailDir, 'post_3.json'), JSON.stringify({ code: 0, result: { id: 3 } }))
  const readDirectory = vi.spyOn(fs, 'readdir')
  try {
    const sources = [{ site: 'idh166.com', id: 1 }, { site: 'idh166.com', id: 3 }]
    expect(await deleteArchivePosts(root, sources)).toEqual(sources)
    expect(readDirectory.mock.calls.filter(([file]) => file === detailDir)).toHaveLength(3)
    expect(await fs.readdir(detailDir)).toEqual(['post_2.json'])
    expect(await fs.readFile(path.join(root, 'idh166.com', 'media', 'shared.jpg'), 'utf8')).toBe('shared')
    expect((await fs.readFile(merged, 'utf8')).trim().split('\n').map(line => JSON.parse(line).id)).toEqual([2])
  }
  finally {
    readDirectory.mockRestore()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleteArchivePosts drops an already removed post without recording a tombstone', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-delete-gone-'))
  try {
    await fs.writeFile(path.join(root, 'posts-merged.jsonl'), `${JSON.stringify({
      site: 'idh166.com',
      id: 4,
      createTime: '2026-12-02 10:00:00',
      title: 'gone',
      content: 'taken down',
      images: [],
    })}\n`)
    await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
    const removed = await deleteArchivePosts(root, [{ site: 'idh166.com', id: 4 }])
    expect(removed).toEqual([{ site: 'idh166.com', id: 4 }])
    expect(await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')).not.toContain('"id":4')
    await expect(fs.access(path.join(root, 'deleted-posts.jsonl'))).rejects.toThrow()
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleteArchivePosts refuses to rewrite when builder source changed after startup', async () => {
  const root = await fixture()
  const mergedPath = path.join(root, 'posts-merged.jsonl')
  const indexPath = path.join(root, 'index.html')
  const mergedBefore = await fs.readFile(mergedPath, 'utf8')
  const indexBefore = await fs.readFile(indexPath, 'utf8')
  const original = archiveBuilderStamp.read
  archiveBuilderStamp.read = () => 'changed-after-startup'
  try {
    await expect(deleteArchivePosts(root, [{ site: 'idh166.com', id: 1 }])).rejects.toBeInstanceOf(ArchiveBuilderStaleError)
    expect(await fs.readFile(mergedPath, 'utf8')).toBe(mergedBefore)
    expect(await fs.readFile(indexPath, 'utf8')).toBe(indexBefore)
    await expect(fs.access(path.join(root, 'deleted-posts.jsonl'))).rejects.toThrow()
    await expect(fs.access(path.join(root, 'idh166.com', 'api', 'posts', 'post_1.json'))).resolves.toBeUndefined()
  }
  finally {
    archiveBuilderStamp.read = original
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleteArchivePosts rejects a path outside the archive before changing files', async () => {
  const root = await fixture()
  const outside = path.join(root, '..', 'outside.jpg')
  const mergedPath = path.join(root, 'posts-merged.jsonl')
  const before = await fs.readFile(mergedPath, 'utf8')
  await fs.appendFile(mergedPath, JSON.stringify({
    site: 'idh166.com',
    id: 9,
    createTime: '2026-12-02 12:00:00',
    title: 'bad',
    content: 'bad body',
    images: [{ url: 'https://idh166.com/out.jpg', path: outside }],
  }) + '\n')
  try {
    await expect(deleteArchivePosts(root, [{ site: 'idh166.com', id: 9 }])).rejects.toThrow(/outside/)
    expect(await fs.readFile(path.join(root, 'idh166.com', 'api', 'posts', 'post_2.json'), 'utf8')).toContain('"id":2')
    expect(await fs.readFile(mergedPath, 'utf8')).toContain(before.trim().split('\n')[1])
    await expect(fs.access(path.join(root, 'deleted-posts.jsonl'))).rejects.toThrow()
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleteArchivePosts removes one content version and keeps the other', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-delete-version-'))
  const oldPost = { id: 7, content: 'old body', media: [] as string[] }
  const nextPost = { id: 7, content: 'new body', media: [] as string[] }
  const oldKey = contentKey(oldPost)
  const nextKey = contentKey(nextPost)
  const detailDir = path.join(root, 'idh166.com', 'api', 'posts')
  try {
    await fs.mkdir(detailDir, { recursive: true })
    await fs.writeFile(path.join(detailDir, 'post_7.json'), JSON.stringify({ result: oldPost }))
    await fs.writeFile(path.join(detailDir, `post_7_${nextKey}.json`), JSON.stringify({ result: nextPost }))
    const comments = path.join(root, 'idh166.com', 'comments.jsonl')
    await fs.writeFile(comments, '{"id":17,"postId":7}\n')
    const posts = [
      { site: 'idh166.com', id: 7, contentKey: oldKey, createTime: '2026-12-02 10:00:00', title: 'old', content: 'old body', images: [] },
      { site: 'idh166.com', id: 7, contentKey: nextKey, createTime: '2026-12-08 10:00:00', title: 'new', content: 'new body', images: [] },
    ]
    await fs.writeFile(path.join(root, 'posts-merged.jsonl'), posts.map(post => JSON.stringify(post)).join('\n') + '\n')
    await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
    const removed = await deleteArchivePosts(root, [{ site: 'idh166.com', id: 7, contentKey: nextKey }])
    expect(removed).toEqual([{ site: 'idh166.com', id: 7, contentKey: nextKey }])
    const merged = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
    expect(merged).toContain('old body')
    expect(merged).not.toContain('new body')
    expect(await fs.readFile(comments, 'utf8')).toContain('"postId":7')
    expect(await fs.readFile(path.join(detailDir, 'post_7.json'), 'utf8')).toContain('old body')
    await expect(fs.access(path.join(detailDir, `post_7_${nextKey}.json`))).rejects.toThrow()
    const deleted = await fs.readFile(path.join(root, 'deleted-posts.jsonl'), 'utf8')
    expect(deleted).toContain(`"contentKey":"${nextKey}"`)
    expect(deleted).not.toContain(`"contentKey":"${oldKey}"`)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleteArchivePosts removes a version card whose contentKey is only on sources', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-delete-source-key-'))
  const oldPost = { id: 7, content: 'old body', media: ['/api/resource/image/shared.jpg'], status: 0, isPrivate: 0 }
  const nextPost = { ...oldPost, content: 'new body' }
  const oldKey = contentKey(oldPost)
  const nextKey = contentKey(nextPost)
  const detailDir = path.join(root, 'idh166.com', 'api', 'posts')
  try {
    await fs.mkdir(detailDir, { recursive: true })
    const image = path.join('idh166.com', 'media', 'api', 'resource', 'image', 'shared.jpg')
    await fs.mkdir(path.dirname(path.join(root, image)), { recursive: true })
    await fs.writeFile(path.join(root, image), 'shared')
    await fs.writeFile(path.join(detailDir, 'post_7.json'), JSON.stringify({ result: oldPost }))
    await fs.writeFile(path.join(detailDir, `post_7_${nextKey}.json`), JSON.stringify({ result: nextPost }))
    const sourceFile = path.join(root, 'idh166.com', 'posts.jsonl')
    await fs.writeFile(sourceFile, [oldPost, nextPost].map(post => JSON.stringify(post)).join('\n') + '\n')
    const row = {
      site: 'idh166.com',
      id: 7,
      createTime: '2026-12-08 10:00:00',
      title: 'new',
      content: 'new body',
      images: [{ url: 'https://idh166.com/api/resource/image/shared.jpg', path: image.split(path.sep).join('/') }],
      sources: [{ site: 'idh166.com', id: 7, contentKey: nextKey }],
    }
    await fs.writeFile(path.join(root, 'posts-merged.jsonl'), `${JSON.stringify(row)}\n`)
    await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
    const removed = await deleteArchivePosts(root, [{ site: 'idh166.com', id: 7, contentKey: nextKey }])
    expect(removed).toEqual([{ site: 'idh166.com', id: 7, contentKey: nextKey }])
    const merged = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
    const html = await fs.readFile(path.join(root, 'index.html'), 'utf8')
    expect(merged).toContain('old body')
    expect(merged).not.toContain('new body')
    expect(html).toContain('old body')
    expect(html).not.toContain('new body')
    expect(await fs.readFile(sourceFile, 'utf8')).toBe(JSON.stringify(oldPost) + '\n')
    expect(await fs.readFile(path.join(root, image), 'utf8')).toBe('shared')
    expect(await fs.readFile(path.join(detailDir, 'post_7.json'), 'utf8')).toContain('old body')
    await expect(fs.access(path.join(detailDir, `post_7_${nextKey}.json`))).rejects.toThrow()
    const deleted = await fs.readFile(path.join(root, 'deleted-posts.jsonl'), 'utf8')
    expect(deleted).toContain(`"contentKey":"${nextKey}"`)
    expect(deleted).not.toContain(`"contentKey":"${oldKey}"`)
    await publishIncrementalArchive(['idh166.com'], { outDir: root, log: () => {} } as CrawlOptions)
    const restored = await fs.readFile(path.join(root, 'posts-merged.jsonl'), 'utf8')
    expect(restored).toContain('old body')
    expect(restored).not.toContain('new body')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('deleting one source of a group republishes its unrequested source from posts.jsonl', async () => {
  const root = await fixture()
  try {
    const survivor = { id: 8, content: 'independent surviving source' }
    const site = 'yq141.com'
    await fs.mkdir(path.join(root, site))
    await fs.writeFile(path.join(root, site, 'posts.jsonl'), JSON.stringify(survivor) + '\n')
    const deletedKey = contentKey({ id: 1, media: ['/api/resource/image/only.jpg'] })
    const mergedPath = path.join(root, 'posts-merged.jsonl')
    const rows = (await fs.readFile(mergedPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    rows[0].sources = [
      { site: 'idh166.com', id: 1, contentKey: deletedKey },
      { site, id: survivor.id, contentKey: contentKey(survivor) },
    ]
    await fs.writeFile(mergedPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    await deleteArchivePosts(root, [rows[0].sources[0]])
    const updated = (await fs.readFile(mergedPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(updated.find(row => row.site === site)?.sources).toEqual([rows[0].sources[1]])
    expect(updated.some(row => row.id === 1)).toBe(false)
    expect(await fs.readFile(path.join(root, 'index.html'), 'utf8')).toContain(survivor.content)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('crawl reads deleted posts from the authenticated archive directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deleted-posts-'))
  try {
    await recordDeletedPosts(path.join(root, 'authenticated'), [{ site: 'Yq141.com', id: 9 }])
    await recordDeletedPosts(path.join(root, 'authenticated'), [{ site: 'yq141.com', id: 9 }])
    const keys = await readDeletedPostKeys(root)
    expect(keys).toEqual(new Set(['yq141.com#9']))
    const lines = (await fs.readFile(path.join(root, 'authenticated', 'deleted-posts.jsonl'), 'utf8')).trim().split(/\r?\n/)
    expect(lines).toHaveLength(1)
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
