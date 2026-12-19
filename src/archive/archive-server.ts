import { crawlDestination, pinArchiveRoot } from '../incremental/incremental.ts'
import { createReadStream, watch, type FSWatcher } from 'node:fs'
import { createHash } from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ArchiveBuilderStaleError } from './archive-builder-stamp.ts'
import { isFavoriteKeyList, readArchiveFavorites, restoreArchiveFavorites, updateArchiveFavorites, type FavoriteAction } from './archive-favorites.ts'
import { deleteArchivePosts, type ArchiveSource } from './archive.ts'
import { deletedPostKey } from '../posts/deleted-posts.ts'
import { openScheduleLog } from '../schedule/schedule-log.ts'

const ERROR_LOG = 'archive-error.log'

const RELOAD_SCRIPT = `<script>
(function () {
  if (!window.EventSource) return
  var source = new EventSource('/archive/reload')
  function syncFavorites() {
    window.dispatchEvent(new Event('archive-favorites-changed'))
  }
  source.addEventListener('open', syncFavorites)
  source.addEventListener('favorites', syncFavorites)
  source.addEventListener('reload', function (event) {
    var parts = event.data.split(':')
    var detail = parts[0] === '__TEMPLATE_HASH__' ? parts[1] : null
    if (window.dispatchEvent(new CustomEvent('archive-before-reload', { cancelable: true, detail: detail })))
      location.reload()
  })
})()
</script>
`

export interface RunningArchiveServer {
  url: string
  close: () => Promise<void>
}

async function archiveRoot(): Promise<string> {
  const args = process.argv.slice(2)
  let outDir: string | undefined
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--out')
      continue
    const value = args[++index]
    if (!value)
      throw new Error('missing value for --out')
    outDir = value
  }
  const { base, managed } = crawlDestination(outDir ?? 'data')
  return managed ? pinArchiveRoot(base) : base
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
  if (!fromRoot || fromRoot.startsWith('..') || path.isAbsolute(fromRoot) || fromRoot.toLowerCase().startsWith(ERROR_LOG))
    return null
  return target
}

function isIndexPage(root: string, file: string): boolean {
  return path.resolve(file).toLowerCase() === path.join(root, 'index.html').toLowerCase()
}

function pageRevision(html: string) {
  const match = /<script type="application\/json" id="post-data">([\s\S]*?)<\/script>/.exec(html)
  if (!match) return 'index.html'
  const template = html.slice(0, match.index) + html.slice(match.index + match[0].length)
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  return hash(template) + ':' + hash(match[1]!)
}

function withReload(html: string): string {
  if (html.includes('/archive/reload'))
    return html
  const closing = html.lastIndexOf('</html>')
  const script = RELOAD_SCRIPT.replace('__TEMPLATE_HASH__', pageRevision(html).split(':')[0]!)
  if (closing === -1)
    return html + script
  return `${html.slice(0, closing)}${script}${html.slice(closing)}`
}

function eventName(filename: string | Buffer | null): string {
  if (!filename)
    return ''
  const value = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename
  return path.basename(value).toLowerCase()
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

function writeClient(client: http.ServerResponse, chunk: string): void {
  if (client.destroyed || client.writableEnded)
    return
  try {
    client.write(chunk)
  }
  catch {
    client.destroy()
  }
}

export async function startArchiveServer(root: string, port = 0): Promise<RunningArchiveServer> {
  const archive = path.resolve(root)
  const indexPath = path.join(archive, 'index.html')
  await fs.access(indexPath)
  let chain = Promise.resolve()
  let logQueue = Promise.resolve()
  function logDeletionError(phase: string, message: string, stack: string, sources: ArchiveSource[], time = new Date().toISOString()) {
    const record = {
      time, phase, message: message.slice(0, 4096), stack: stack.slice(0, 8192),
      sources: sources.filter(s => typeof s?.site === 'string' && Number.isSafeInteger(s.id))
        .map(s => ({ site: s.site.slice(0, 255), id: s.id })),
    }
    // Keep every line valid JSON even for unusually large batches.
    const total = record.sources.length
    while (Buffer.byteLength(JSON.stringify(record)) > 1_000_000)
      record.sources.length = Math.floor(record.sources.length / 2)
    const write = logQueue.then(async () => {
      const log = await openScheduleLog(path.join(archive, ERROR_LOG))
      log.write(JSON.stringify({ ...record, total }) + '\n')
      await log.close()
    })
    logQueue = write.catch(error => console.error('删除错误日志写入失败', error))
    return write
  }
  const clients = new Set<http.ServerResponse>()
  let reloadTimer: ReturnType<typeof setTimeout> | undefined

  const publish = (event: 'reload' | 'favorites', revision = 'index.html'): void => {
    const payload = event === 'reload' ? `event: reload\ndata: ${revision}\n\n` : 'event: favorites\ndata: changed\n\n'
    for (const client of clients)
      writeClient(client, payload)
  }

  // index.html is replaced by delete-then-rename. Wait until the new file is present.
  const scheduleReload = (attempt = 0): void => {
    clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => {
      void fs.readFile(indexPath, 'utf8').then((html) => {
        if (html)
          publish('reload', pageRevision(html))
        else if (attempt < 8)
          scheduleReload(attempt + 1)
      }).catch(() => {
        if (attempt < 8)
          scheduleReload(attempt + 1)
      })
    }, 100)
  }

  const watcher: FSWatcher = watch(archive, { persistent: true }, (_event, filename) => {
    if (eventName(filename) === 'index.html')
      scheduleReload()
  })
  watcher.on('error', () => {})

  const heartbeat = setInterval(() => {
    for (const client of clients)
      writeClient(client, ': ping\n\n')
  }, 25_000)
  heartbeat.unref()

  const server = http.createServer((request, response) => {
    void handle(request, response)
  })

  async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    let deleteSources: ArchiveSource[] | undefined
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/archive/favorites' || url.pathname === '/archive/delete-error') {
        response.setHeader('Cache-Control', 'no-store')
        const bound = server.address()
        const host = request.headers.host?.toLowerCase()
        const origin = request.headers.origin
        if (!bound || typeof bound === 'string' || (host !== `127.0.0.1:${bound.port}` && host !== `localhost:${bound.port}`)
          || (origin && origin !== `http://${host}`)) {
          sendJson(response, 403, { error: 'Local archive origin required' })
          return
        }
        if (url.pathname === '/archive/delete-error') {
          if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
            sendJson(response, 400, { error: 'Expected a JSON POST' })
            return
          }
          const report = JSON.parse(await readBody(request))
          if (!['network', 'response', 'server', 'partial', 'render', 'favorites'].includes(report?.phase)
            || typeof report.message !== 'string' || typeof report.stack !== 'string'
            || typeof report.time !== 'string' || !Number.isFinite(Date.parse(report.time)) || !Array.isArray(report.sources)) {
            sendJson(response, 400, { error: 'Invalid deletion report' })
            return
          }
          await logDeletionError(report.phase, report.message, report.stack, report.sources, new Date(report.time).toISOString())
          sendJson(response, 200, { logged: true })
          return
        }
        const sendFavorites = (saved: Awaited<ReturnType<typeof readArchiveFavorites>>) => {
          sendJson(response, 200, url.searchParams.has('times') ? saved : { keys: saved.keys })
          if (request.method === 'POST') publish('favorites')
        }
        if (request.method === 'GET') {
          sendFavorites(await readArchiveFavorites(archive))
          return
        }
        if (request.method !== 'POST') {
          sendJson(response, 405, { error: 'method not allowed' })
          return
        }
        if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          sendJson(response, 415, { error: 'Favorites require application/json' })
          return
        }
        const body = JSON.parse(await readBody(request)) as { action?: FavoriteAction | 'restore'; keys?: unknown; text?: unknown } | null
        if (body?.action === 'restore' && typeof body.text === 'string') {
          sendFavorites(await restoreArchiveFavorites(archive, body.text))
          return
        }
        if ((body?.action !== 'add' && body?.action !== 'remove' && body?.action !== 'import'
          && body?.action !== 'markFriend' && body?.action !== 'unmarkFriend') || !isFavoriteKeyList(body.keys)) {
          sendJson(response, 400, { error: 'Invalid favorites update' })
          return
        }
        sendFavorites(await updateArchiveFavorites(archive, body.action, body.keys))
        return
      }
      if (request.method === 'POST' && url.pathname === '/archive/delete') {
        const body = JSON.parse(await readBody(request)) as { sources?: ArchiveSource[] }
        if (!Array.isArray(body.sources)) {
          sendJson(response, 400, { error: 'sources must be an array' })
          return
        }
        deleteSources = body.sources
        const run = chain.then(() => deleteArchivePosts(archive, body.sources ?? []))
        chain = run.then(() => {}, () => {})
        const removed = await run
        let favorites
        let favoriteError
        if (removed.length) {
          try {
            favorites = await updateArchiveFavorites(archive, 'remove', removed.map(source => deletedPostKey(source.site, source.id, source.contentKey)))
          }
          catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const logged = await logDeletionError('favorites', message, error instanceof Error ? error.stack ?? '' : '', removed).then(() => true, () => false)
            favoriteError = { message, logged }
          }
        }
        sendJson(response, 200, { removed, favoriteKeys: favorites?.keys, favoriteTimes: favorites?.times, friendKeys: favorites?.friendKeys, favoriteError })
        if (favorites) publish('favorites')
        return
      }
      if (request.method === 'GET' && url.pathname === '/archive/reload') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
        })
        response.write('retry: 1000\n\n')
        clients.add(response)
        response.on('close', () => clients.delete(response))
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { error: 'method not allowed' })
        return
      }
      const file = fileInArchive(archive, url.pathname)
      if (!file) {
        sendJson(response, 400, { error: 'invalid path' })
        return
      }
      if (isIndexPage(archive, file)) {
        const page = Buffer.from(withReload(await fs.readFile(file, 'utf8')))
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': page.length,
          'Cache-Control': 'no-cache',
        })
        response.end(request.method === 'HEAD' ? undefined : page)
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
      if (!response.headersSent) {
        const stale = error instanceof ArchiveBuilderStaleError
        const logged = deleteSources
          ? await logDeletionError('server', message, error instanceof Error ? error.stack ?? '' : '', deleteSources).then(() => true, () => false)
          : undefined
        sendJson(response, stale ? 409 : 400, { error: message, code: stale ? 'stale-builder' : undefined, logged })
      }
      else
        response.destroy()
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('archive server has no TCP port')

  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      clearTimeout(reloadTimer)
      clearInterval(heartbeat)
      watcher.close()
      for (const client of clients)
        client.end()
      clients.clear()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
    },
  }
}

async function main(): Promise<void> {
  const root = await archiveRoot()
  const port = Number(process.env.ARCHIVE_PORT ?? 33333)
  const server = await startArchiveServer(root, port)
  console.log(`archive ${server.url}`)
}

if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
