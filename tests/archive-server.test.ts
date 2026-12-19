import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { archiveBuilderStamp } from '../src/archive/archive-builder-stamp.ts'
import { startArchiveServer } from '../src/archive/archive-server.ts'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function readUntil(body: ReadableStream<Uint8Array> | null, needle: string): Promise<string> {
  if (!body)
    throw new Error('missing response body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  while (!text.includes(needle)) {
    const { done, value } = await reader.read()
    if (done)
      break
    text += decoder.decode(value, { stream: true })
  }
  return text
}

test('favorites persist across server restarts and merge simultaneous edits', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-favorites-'))
  const file = path.join(root, 'favorites.jsonl')
  const first = 'idh166.com#7#1111111111111111'
  const second = 'idh166.com#7#2222222222222222'
  const legacy = 'yq141.com#12'
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  let server = await startArchiveServer(root)
  const request = (action: string, keys: string[], origin = server.url) => fetch(`${server.url}/archive/favorites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ action, keys }),
  })
  const read = async () => {
    const response = await fetch(`${server.url}/archive/favorites`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    return (await response.json()).keys as string[]
  }
  try {
    expect(await read()).toEqual([])
    await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' })
    const edits = await Promise.all([request('add', [first]), request('add', [second])])
    for (const edit of edits) expect(edit.status).toBe(200)
    expect((await read()).sort()).toEqual([first, second])
    const added = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(added).toHaveLength(2)
    const survivor = added.find(item => item.contentKey === '2222222222222222')
    expect(survivor).toEqual({ site: 'idh166.com', id: 7, contentKey: '2222222222222222', favoritedAt: expect.any(String) })
    expect(new Date(survivor.favoritedAt).toISOString()).toBe(survivor.favoritedAt)
    expect((await request('add', [second])).status).toBe(200)
    expect((await request('import', [legacy])).status).toBe(200)
    expect((await request('remove', [legacy])).status).toBe(200)
    expect((await request('import', [legacy])).status).toBe(200)
    expect((await read()).sort()).toEqual([first, second])
    expect((await request('remove', [first], 'http://foreign.example')).status).toBe(403)
    expect((await request('add', ['../posts.jsonl'])).status).toBe(400)
    await server.close()
    server = await startArchiveServer(root)
    expect((await read()).sort()).toEqual([first, second])
    expect(await (await request('remove', [first])).json()).toEqual({ keys: [second] })
    expect(await fs.readFile(file, 'utf8')).toBe(JSON.stringify(survivor) + '\n')
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('friend marks persist per favorite version without changing order or reviving removed keys', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-friend-'))
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  const server = await startArchiveServer(root)
  const url = server.url + '/archive/favorites?times'
  const update = async (body: object) => (await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json()
  const keys = ['idh166.com#7#1111111111111111', 'idh166.com#7#2222222222222222']
  try {
    const before = await update({ action: 'add', keys })
    const marked = { ...before, friendKeys: [keys[0]] }
    expect(await update({ action: 'markFriend', keys: [keys[0], 'yq141.com#8'] })).toEqual(marked)
    expect(await (await fetch(url)).json()).toEqual(marked)
    const text = await fs.readFile(path.join(root, 'favorites.jsonl'), 'utf8')
    expect(JSON.parse(text.split('\n')[0]!).friendAdded).toBe(true)
    expect(await update({ action: 'unmarkFriend', keys })).toEqual(before)
    await update({ action: 'remove', keys })
    expect(await update({ action: 'markFriend', keys })).toEqual({ keys: [], times: [], friendKeys: [] })
    expect(await update({ action: 'restore', text })).toEqual(marked)
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('favorites return newest first across restore, reload and removal without rewriting file order', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-favorites-order-'))
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  const server = await startArchiveServer(root)
  const url = server.url + '/archive/favorites'
  const update = async (body: object) => (await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json()
  try {
    const times = [null, '2026-12-11T09:00:00+08:00', '2026-12-11T02:00:00Z', 'invalid']
    const text = times.map((favoritedAt, id) => JSON.stringify({ site: 'idh166.com', id, favoritedAt })).join('\n') + '\n'
    const keys = [2, 1, 0, 3].map(id => 'idh166.com#' + id)
    expect(await update({ action: 'restore', text })).toEqual({ keys })
    expect(await (await fetch(url)).json()).toEqual({ keys })
    expect(await (await fetch(url + '?times')).json()).toEqual({
      keys, times: [Date.parse(times[2]!), Date.parse(times[1]!), null, null], friendKeys: [],
    })
    expect(await fs.readFile(path.join(root, 'favorites.jsonl'), 'utf8')).toBe(text)
    expect(await update({ action: 'remove', keys: [keys[1]] })).toEqual({ keys: [keys[0], ...keys.slice(2)] })
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('migration preserves keyed versions, import history and an empty JSONL after removing all favorites', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-favorites-migrate-'))
  const jsonl = path.join(root, 'favorites.jsonl')
  const old = path.join(root, 'favorites.json')
  const first = 'idh166.com#7#1111111111111111'
  const second = 'yq141.com#12'
  const previousImport = ['idh166.com#9']
  const digest = createHash('sha256').update(JSON.stringify(previousImport)).digest('hex')
  const legacy = JSON.stringify({ version: 1, keys: [first, second, first], legacyImports: [digest] })
  await fs.writeFile(old, legacy)
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  const server = await startArchiveServer(root)
  const url = server.url + '/archive/favorites'
  const update = (body: object) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    const responses = await Promise.all([fetch(url), fetch(url)])
    for (const response of responses) expect(await response.json()).toEqual({ keys: [first, second] })
    expect(await fs.readFile(old + '.bak', 'utf8')).toBe(legacy)
    expect((await fs.readFile(jsonl, 'utf8')).trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { site: 'idh166.com', id: 7, contentKey: '1111111111111111', favoritedAt: null },
      { site: 'yq141.com', id: 12, favoritedAt: null },
    ])
    expect(await (await update({ action: 'import', keys: previousImport })).json()).toEqual({ keys: [first, second] })
    expect(await (await update({ action: 'remove', keys: [first, second] })).json()).toEqual({ keys: [] })
    expect(await fs.readFile(jsonl, 'utf8')).toBe('')
    await fs.writeFile(old, legacy)
    expect(await (await fetch(url)).json()).toEqual({ keys: [] })
    const row = { site: 'idh166.com', id: 7, contentKey: '1111111111111111', favoritedAt: '2026-12-11T01:00:00.000Z' }
    const text = JSON.stringify(row) + '\r\n'
    expect(await (await update({ action: 'restore', text })).json()).toEqual({ keys: [first] })
    expect(await (await update({ action: 'restore', text: legacy })).json()).toEqual({ keys: [first, second] })
    expect((await fs.readFile(jsonl, 'utf8')).split('\n')[0]).toBe(JSON.stringify(row))
    const invalid = await update({ action: 'restore', text: text + '{"site":"yq141.com","id":12,"deletedAt":"x"}' })
    expect(invalid.status).toBe(400)
    expect(await (await fetch(url)).json()).toEqual({ keys: [first, second] })
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test.each(['favorites.json', 'favorites.jsonl'])('preserves unreadable %s when a write fails', async name => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-favorites-invalid-'))
  const file = path.join(root, name)
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  await fs.writeFile(file, '{invalid')
  const server = await startArchiveServer(root)
  try {
    const result = await fetch(`${server.url}/archive/favorites`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', keys: ['idh166.com#7'] }),
    })
    expect(result.status).toBe(400)
    expect(await fs.readFile(file, 'utf8')).toBe('{invalid')
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('favorite writes notify open pages without reloading or exposing source keys', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-favorites-events-'))
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  const server = await startArchiveServer(root)
  try {
    const page = await (await fetch(server.url)).text()
    expect(page).toContain("source.addEventListener('favorites', syncFavorites)")
    for (const action of ['add', 'remove', 'restore']) {
      const stream = await fetch(server.url + '/archive/reload')
      const event = readUntil(stream.body, 'event: favorites')
      const row = { site: 'idh166.com', id: 7, favoritedAt: null }
      const response = await fetch(server.url + '/archive/favorites', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'restore' ? { action, text: JSON.stringify(row) } : { action, keys: ['idh166.com#7'] }),
      })
      expect(response.status).toBe(200)
      expect(await event).toBe('retry: 1000\n\nevent: favorites\ndata: changed\n\n')
    }
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('delete error reports stay local, serialize concurrent writes and wrap at 1 MiB', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-error-'))
  const file = path.join(root, 'archive-error.log')
  await fs.writeFile(path.join(root, 'index.html'), '<html></html>')
  await fs.writeFile(file, Buffer.alloc(1024 * 1024))
  const server = await startArchiveServer(root)
  try {
    const report = (id: number, origin = server.url, phase = 'render') => fetch(server.url + '/archive/delete-error', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({
        phase, time: '2026-12-17T15:00:00.000Z', message: '渲染失败', stack: 'Error\n at refreshShown',
        sources: [{ site: 'example.com', id, content: 'private' }],
      }),
    })
    expect((await report(1, 'https://foreign.example')).status).toBe(403)
    expect((await report(2, server.url, 'invalid')).status).toBe(400)
    const responses = await Promise.all([report(3), report(4)])
    for (const response of responses) expect(await response.json()).toEqual({ logged: true })
    const rows = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.sources[0].id).sort()).toEqual([3, 4])
    expect(rows[0]).toMatchObject({ phase: 'render', message: '渲染失败', stack: 'Error\n at refreshShown' })
    expect(rows[0].sources[0]).not.toHaveProperty('content')
    expect((await fetch(server.url + '/archive-error.log')).ok).toBe(false)
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('delete reports stale builder code and leaves the archive unchanged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-server-stale-'))
  const indexPath = path.join(root, 'index.html')
  const mergedPath = path.join(root, 'posts-merged.jsonl')
  await fs.writeFile(indexPath, '<html>keep</html>')
  await fs.writeFile(mergedPath, '{"site":"idh166.com","id":1}\n')
  const original = archiveBuilderStamp.read
  archiveBuilderStamp.read = () => 'changed-after-startup'
  const server = await startArchiveServer(root)
  try {
    const response = await fetch(`${server.url}/archive/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: [{ site: 'idh166.com', id: 1 }] }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'stale-builder', logged: true })
    const report = JSON.parse(await fs.readFile(path.join(root, 'archive-error.log'), 'utf8'))
    expect(report).toMatchObject({ phase: 'server', sources: [{ site: 'idh166.com', id: 1 }] })
    expect(report.stack).toContain('ArchiveBuilderStaleError')
    expect(await fs.readFile(indexPath, 'utf8')).toBe('<html>keep</html>')
    expect(await fs.readFile(mergedPath, 'utf8')).toBe('{"site":"idh166.com","id":1}\n')
  }
  finally {
    archiveBuilderStamp.read = original
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('reload identifies the template and exact remaining post data separately after deletion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-revision-'))
  const index = path.join(root, 'index.html')
  const html = (data: string) => `<html><script type="application/json" id="post-data">${data}</script></html>`
  await fs.writeFile(index, html('[{"id":1},{"id":2}]'))
  const server = await startArchiveServer(root)
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  try {
    const page = await (await fetch(server.url)).text()
    const template = hash('<html></html>')
    expect(page).toContain(template)
    const events = await fetch(server.url + '/archive/reload')
    const remaining = '[{"id":2}]'
    const changed = readUntil(events.body, 'event: reload')
    await fs.writeFile(index, html(remaining))
    expect(await changed).toContain(`data: ${template}:${hash(remaining)}`)
    await fs.writeFile(index, html(remaining) + '<!-- updated -->')
    expect(await (await fetch(server.url)).text()).not.toContain(template)
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('index.html reloads when the file changes and other files stay untouched', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-server-'))
  const indexPath = path.join(root, 'index.html')
  const original = '<html><p>one</p></html>'
  await fs.writeFile(indexPath, original)
  await fs.writeFile(path.join(root, 'note.txt'), 'note')
  const server = await startArchiveServer(root)
  try {
    const first = await fetch(`${server.url}/`)
    const html = await first.text()
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe('no-cache')
    expect(html).toContain('<p>one</p>')
    expect(html).toContain("new EventSource('/archive/reload')")
    expect(html.endsWith('</html>')).toBe(true)
    expect(await fs.readFile(indexPath, 'utf8')).toBe(original)

    const head = await fetch(`${server.url}/`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(Number(head.headers.get('content-length'))).toBe(Buffer.byteLength(html))
    expect(await head.text()).toBe('')

    const note = await fetch(`${server.url}/note.txt`)
    expect(await note.text()).toBe('note')
    expect(note.headers.get('content-type')).not.toContain('text/html')

    const stream = await fetch(`${server.url}/archive/reload`)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const reload = readUntil(stream.body, 'event: reload')
    await fs.writeFile(path.join(root, 'note.txt'), 'changed')
    const early = await Promise.race([
      reload.then(() => 'reload'),
      sleep(500).then(() => 'quiet'),
    ])
    expect(early).toBe('quiet')

    await fs.writeFile(indexPath, '<html><p>two</p></html>')
    expect(await reload).toContain('event: reload')
    const second = await fetch(`${server.url}/`)
    const updated = await second.text()
    expect(updated).toContain('<p>two</p>')
    expect(updated).toContain("new EventSource('/archive/reload')")
    expect(await fs.readFile(indexPath, 'utf8')).toBe('<html><p>two</p></html>')
  }
  finally {
    await server.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
