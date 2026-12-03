import { createReadStream } from 'node:fs'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { deleteArchivePosts, type ArchiveSource } from './archive.ts'

function archiveRoot(): string {
  const args = process.argv.slice(2)
  let outDir = 'data/authenticated'
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--out')
      continue
    const value = args[++index]
    if (!value)
      throw new Error('missing value for --out')
    outDir = value
  }
  return path.resolve(outDir)
}

function contentType(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8'
    case '.json':
    case '.jsonl':
      return 'application/json; charset=utf-8'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.png':
      return 'image/png'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    case '.mp4':
      return 'video/mp4'
    default:
      return 'application/octet-stream'
  }
}

function fileInArchive(root: string, urlPath: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0] ?? '/')
  }
  catch {
    return null
  }
  const relative = decoded.replace(/^\/+/, '')
  if (!relative || relative.includes('\0'))
    return path.join(root, 'index.html')
  const target = path.resolve(root, relative)
  const fromRoot = path.relative(root, target)
  if (!fromRoot || fromRoot.startsWith('..') || path.isAbsolute(fromRoot))
    return null
  return target
}

async function readBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buffer.length
    if (size > 1_000_000)
      throw new Error('Request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

async function main(): Promise<void> {
  const root = archiveRoot()
  await fs.access(path.join(root, 'index.html'))
  let chain = Promise.resolve()
  const port = Number(process.env.ARCHIVE_PORT ?? 4173)
  const server = http.createServer((request, response) => {
    void handle(request, response)
  })

  async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'POST' && url.pathname === '/archive/delete') {
        const body = JSON.parse(await readBody(request)) as { sources?: ArchiveSource[] }
        if (!Array.isArray(body.sources)) {
          sendJson(response, 400, { error: 'sources must be an array' })
          return
        }
        const run = chain.then(() => deleteArchivePosts(root, body.sources ?? []))
        chain = run.then(() => {}, () => {})
        const removed = await run
        sendJson(response, 200, { removed })
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { error: 'method not allowed' })
        return
      }
      const file = fileInArchive(root, url.pathname)
      if (!file) {
        sendJson(response, 400, { error: 'invalid path' })
        return
      }
      const info = await fs.stat(file)
      if (!info.isFile()) {
        sendJson(response, 404, { error: 'not found' })
        return
      }
      response.writeHead(200, {
        'Content-Type': contentType(file),
        'Content-Length': info.size,
      })
      if (request.method === 'HEAD') {
        response.end()
        return
      }
      createReadStream(file).pipe(response)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : 'archive request failed'
      if (!response.headersSent)
        sendJson(response, 400, { error: message })
      else
        response.destroy()
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  console.log(`archive http://127.0.0.1:${port}`)
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
