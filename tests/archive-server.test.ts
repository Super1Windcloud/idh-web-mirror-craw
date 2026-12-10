import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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
    expect(await response.json()).toMatchObject({ code: 'stale-builder' })
    expect(await fs.readFile(indexPath, 'utf8')).toBe('<html>keep</html>')
    expect(await fs.readFile(mergedPath, 'utf8')).toBe('{"site":"idh166.com","id":1}\n')
  }
  finally {
    archiveBuilderStamp.read = original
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
