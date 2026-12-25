import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { auditDeletedContentKeys, pruneDeletedContentKeys } from '../src/posts/deleted-content-key.ts'
import { contentKey } from '../src/posts/post-list-change.ts'

const alpha = { id: 7, content: 'alpha' }
const alphaKey = contentKey(alpha)

test('audit keeps a matching contentKey and drops a line without one', () => {
  const keys = new Map([['idh166.com#7', new Set([alphaKey])]])
  const audit = auditDeletedContentKeys([
    { site: 'idh166.com', id: 7, contentKey: alphaKey, deletedAt: '2026-12-04T00:00:00.000Z' },
    { site: 'idh166.com', id: 8, deletedAt: '2026-12-04T00:00:00.000Z' },
  ], keys)
  expect(audit.kept.map(post => post.id)).toEqual([7])
  expect(audit.removed.map(post => post.id)).toEqual([8])
  expect(audit.valid).toBe(1)
  expect(audit.rewritten).toBe(false)
})

test('audit keeps an unverified key and a key that matches no local snapshot', () => {
  const keys = new Map([['yq141.com#3', new Set([contentKey({ id: 3, content: 'other' })])]])
  const audit = auditDeletedContentKeys([
    { site: 'yq141.com', id: 3, contentKey: alphaKey, deletedAt: '2026-12-04T00:00:00.000Z' },
    { site: 'yq141.com', id: 4, contentKey: alphaKey, deletedAt: '2026-12-04T00:00:00.000Z' },
  ], keys)
  expect(audit.kept).toHaveLength(2)
  expect(audit.removed).toHaveLength(0)
  expect(audit.mismatched).toBe(1)
  expect(audit.unverified).toBe(1)
})

test('prune drops unkeyed tombstones and matching local copies', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deleted-content-key-'))
  const posts = path.join(root, 'idh166.com', 'api', 'posts')
  await fs.mkdir(posts, { recursive: true })
  const other = { id: 7, content: 'other-version' }
  const otherKey = contentKey(other)
  await fs.writeFile(path.join(posts, 'post_7.json'), JSON.stringify({ code: 0, result: alpha }))
  await fs.writeFile(path.join(posts, `post_7_${otherKey}.json`), JSON.stringify({ code: 0, result: other }))
  const stayLine = JSON.stringify({ id: 11, content: 'stay' })
  await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), `${JSON.stringify({ id: 9, content: 'from-jsonl' })}\n${stayLine}\n`)
  const file = path.join(root, 'deleted-posts.jsonl')
  const kept = { site: 'idh166.com', id: 7, contentKey: alphaKey, deletedAt: '2026-12-04T00:00:00.000Z' }
  const jsonlKept = { site: 'idh166.com', id: 9, contentKey: contentKey({ id: 9, content: 'from-jsonl' }), deletedAt: '2026-12-05T00:00:00.000Z' }
  const dropped = { site: 'idh166.com', id: 8, deletedAt: '2026-12-04T00:00:00.000Z' }
  await fs.writeFile(file, [kept, jsonlKept, dropped].map(row => JSON.stringify(row)).join('\n') + '\n')

  const audit = await pruneDeletedContentKeys(root)
  expect(audit.rewritten).toBe(true)
  expect(audit.valid).toBe(2)
  expect(audit.removed.map(post => post.id)).toEqual([8])
  expect(audit.detailCopies).toBe(1)
  expect(audit.jsonlCopies).toBe(1)
  const text = await fs.readFile(file, 'utf8')
  expect(text).toBe(`${JSON.stringify(kept)}\n${JSON.stringify(jsonlKept)}\n`)
  await expect(fs.access(path.join(posts, 'post_7.json'))).rejects.toThrow()
  expect(JSON.parse(await fs.readFile(path.join(posts, `post_7_${otherKey}.json`), 'utf8')).result.content).toBe('other-version')
  expect(await fs.readFile(path.join(root, 'idh166.com', 'posts.jsonl'), 'utf8')).toBe(`${stayLine}\n`)

  const again = await pruneDeletedContentKeys(root)
  expect(again.rewritten).toBe(false)
  expect(again.detailCopies).toBe(0)
  expect(again.jsonlCopies).toBe(0)
  expect(again.valid).toBe(0)
  expect(again.unverified).toBe(1)
  expect(again.mismatched).toBe(1)
  expect(await fs.readFile(file, 'utf8')).toBe(text)
})

test.each(['{"site":', '{"site":"idh166.com","id":10,"contentKey":"not-a-key"}', '{"site":"..","id":1}'])('prune preserves the whole file and matching copies on bad input %s', async bad => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deleted-invalid-'))
  const file = path.join(root, 'deleted-posts.jsonl')
  const detail = path.join(root, 'idh166.com', 'api', 'posts', 'post_7.json')
  const text = [JSON.stringify({ site: 'idh166.com', id: 7, contentKey: alphaKey }), '{"site":"idh166.com","id":8}', bad].join('\n')
  try {
    await fs.mkdir(path.dirname(detail), { recursive: true })
    await fs.writeFile(detail, JSON.stringify(alpha))
    await fs.writeFile(file, text)
    await expect(pruneDeletedContentKeys(root)).rejects.toThrow('第 3 行')
    expect(await fs.readFile(file, 'utf8')).toBe(text)
    expect(await fs.readFile(detail, 'utf8')).toBe(JSON.stringify(alpha))
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('a locked tombstone file survives an atomic replacement failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deleted-locked-'))
  const file = path.join(root, 'deleted-posts.jsonl')
  const text = '{"site":"idh166.com","id":8}\n'
  await fs.writeFile(file, text)
  const rename = vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('locked'), { code: 'EPERM' }))
  try {
    await expect(pruneDeletedContentKeys(root)).rejects.toThrow('locked')
    expect(rename).toHaveBeenCalledTimes(process.platform === 'win32' ? 7 : 1)
    expect(await fs.readFile(file, 'utf8')).toBe(text)
    expect(await fs.readdir(root)).toEqual(['deleted-posts.jsonl'])
  }
  finally {
    rename.mockRestore()
    await fs.rm(root, { recursive: true, force: true })
  }
}, 10_000)

test('prune reads only tombstone candidates and rechecks a replaced detail before removal', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deleted-content-key-'))
  const firstSite = 'idh166.com'
  const secondSite = 'yq141.com'
  const detailDir = (site: string) => path.join(root, site, 'api', 'posts')
  const candidate = path.join(detailDir(firstSite), 'post_7.json')
  const unrelated = path.join(detailDir(firstSite), 'post_8.json')
  const otherSite = path.join(detailDir(secondSite), 'post_7.json')
  const replacement = { ...alpha, content: 'replacement version' }
  const detail = (result: object) => JSON.stringify({ code: 0, result })
  await fs.mkdir(detailDir(firstSite), { recursive: true })
  await fs.mkdir(detailDir(secondSite), { recursive: true })
  await fs.writeFile(candidate, detail(alpha))
  await fs.writeFile(unrelated, detail({ id: 8, content: 'no tombstone' }))
  await fs.writeFile(otherSite, detail(alpha))
  await fs.writeFile(path.join(root, 'deleted-posts.jsonl'), JSON.stringify({ site: firstSite, id: 7, contentKey: alphaKey }) + '\n')
  const originalReadFile = fs.readFile
  let candidateReads = 0
  const readFile = vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
    const data = await originalReadFile(...args)
    if (args[0] === candidate && ++candidateReads === 1)
      await fs.writeFile(candidate, detail(replacement))
    return data
  })
  try {
    const audit = await pruneDeletedContentKeys(root)
    expect(audit).toMatchObject({ valid: 1, detailCopies: 0, rewritten: false })
    expect(candidateReads).toBe(2)
    expect(readFile.mock.calls.map(([file]) => file)).not.toContain(unrelated)
    expect(readFile.mock.calls.map(([file]) => file)).not.toContain(otherSite)
    expect(await originalReadFile(candidate, 'utf8')).toBe(detail(replacement))
  }
  finally {
    readFile.mockRestore()
    await fs.rm(root, { recursive: true, force: true })
  }
})
