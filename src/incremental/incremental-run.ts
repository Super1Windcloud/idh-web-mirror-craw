import { writeAtomic } from '../shared/atomic-file.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { withArchiveLock } from '../archive/archive-lock.ts'
import { PENDING_ARCHIVE_INDEX, publishIncrementalArchive, recoverArchiveDeletion } from '../archive/archive.ts'
import { crawlSites, type CrawlOptions, type SiteReport } from '../crawler/crawler.ts'
import { pinArchiveRoot } from './incremental.ts'
import { deletedPostFiles } from '../posts/deleted-posts.ts'
import { fileStamp } from '../archive/publication-stamp.ts'

async function textOrEmpty(file: string): Promise<string> {
  try { return await fs.readFile(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

// Only staged files are visited. Existing immutable cache files win, and JSONL deltas
// are idempotent if a process exits between installation and publication.
async function installDirectory(from: string, to: string, siteRoot = true): Promise<void> {
  await fs.mkdir(to, { recursive: true })
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const staged = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      await installDirectory(staged, target, false)
      continue
    }
    if (!entry.isFile()) throw new Error('Unexpected staged entry: ' + entry.name)
    if (siteRoot && ['posts.jsonl', 'comments.jsonl', 'users.jsonl', 'failures.jsonl', 'media-manifest.jsonl'].includes(entry.name)) {
      const previous = await textOrEmpty(target)
      const seen = new Set(previous.split(/\r?\n/))
      const additions = (await fs.readFile(staged, 'utf8')).split(/\r?\n/).filter(line => line && !seen.has(line))
      if (additions.length)
        await writeAtomic(target, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + additions.join('\n') + '\n')
      continue
    }
    if (siteRoot && entry.name === 'report.json') {
      await writeAtomic(target, await fs.readFile(staged, 'utf8'))
      continue
    }
    const info = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (info && info.size > 0) continue
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      await fs.copyFile(staged, temp, fs.constants.COPYFILE_EXCL)
      await fs.rename(temp, target)
    }
    finally { await fs.rm(temp, { force: true }) }
  }
}

interface PendingRun {
  id: string
  revision: string
  sites: string[]
  reports: SiteReport[]
  error?: string
  startedAt: string
  finishedAt?: string
  publication?: 'published' | 'unchanged' | 'incomplete'
  tracksIndexRename?: true
}

function restorePublication(run: PendingRun, text: string, fromCache = false): void {
  if (!text) return
  let saved
  try { saved = JSON.parse(text) }
  catch { return }
  const receipt = fromCache ? saved?.receipt : saved
  if (receipt?.runId !== run.id || !['published', 'unchanged', 'incomplete'].includes(receipt.publication)) return
  run.publication = receipt.publication
  run.finishedAt = receipt.finishedAt
}

export async function crawlAndPublish(sites: string[], options: CrawlOptions, preflight?: () => Promise<void>): Promise<SiteReport[]> {
  for (const site of sites) {
    if (!site || site === '.' || site === '..' || path.basename(site) !== site)
      throw new Error('Invalid archive site')
  }
  const root = await pinArchiveRoot(options.outDir)
  const work = path.join(path.dirname(root), '.' + path.basename(root) + '-crawl-work')
  function stageFor(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid crawl run id')
    const stage = path.resolve(work, 'stage-' + id)
    if (path.dirname(stage) !== path.resolve(work)) throw new Error('Invalid staging directory')
    return stage
  }
  const pending = path.join(work, 'ready.json')
  // Only this archive's serialized crawler owns this file. Its rename onto index.html
  // both publishes the final index and leaves durable evidence in a tracked run.
  const pendingIndex = path.join(root, PENDING_ARCHIVE_INDEX)
  const indexWasPublished = async (run: PendingRun) => run.tracksIndexRename && await fileStamp(pendingIndex) === '-'
  const inputRevision = async () => JSON.stringify(await Promise.all([
    path.join(root, 'posts-merged.jsonl'), ...deletedPostFiles(options.outDir, root),
  ].map(fileStamp)))
  const logRun = async (run: PendingRun, status: string, error?: string) => {
    const report = JSON.stringify({ runId: run.id, startedAt: run.startedAt, finishedAt: run.finishedAt ?? new Date().toISOString(), status, publication: run.publication, error, sites: run.reports }, null, 2) + '\n'
    await writeAtomic(path.join(options.outDir, 'runs', run.id + '.json'), report)
    const latest = path.join(options.outDir, 'summary.json')
    const previous = await textOrEmpty(latest)
    let legacy = Boolean(previous)
    if (previous) {
      try { legacy = !JSON.parse(previous)?.runId }
      catch { /* preserve an unreadable historical report as well */ }
    }
    if (legacy)
      await fs.copyFile(latest, path.join(options.outDir, 'runs', 'legacy-summary.json'), fs.constants.COPYFILE_EXCL)
        .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    await writeAtomic(latest, report)
  }

  // Serialize crawlers independently of archive readers, user deletions and scheduled cleanup.
  return withArchiveLock(work, async () => {
    const finishReport = async (run: PendingRun) => {
      if (!run.publication) throw new Error('Missing publication result')
      await logRun(run, run.error ? 'partial' : run.publication, run.error)
      await fs.unlink(pending)
    }
    const commit = async (run: PendingRun): Promise<boolean> => withArchiveLock(root, async () => {
      await recoverArchiveDeletion(root)
      if (await inputRevision() !== run.revision) {
        await logRun(run, 'superseded', '抓取期间归档已变化，重新读取当前版本')
        await fs.unlink(pending)
        return false
      }
      const stage = stageFor(run.id)
      for (const site of run.sites) {
        if (!site || site === '.' || site === '..' || path.basename(site) !== site)
          throw new Error('Invalid archive site')
        const directory = path.join(stage, site)
        if (await fileStamp(directory) !== '-') await installDirectory(directory, path.join(root, site))
      }
      run.publication = await publishIncrementalArchive(run.sites, { ...options, archiveRoot: root }, {
        crawlIncomplete: Boolean(run.error), runId: run.id, trackIndexRename: run.tracksIndexRename,
      })
      run.finishedAt = new Date().toISOString()
      await writeAtomic(pending, JSON.stringify(run))
      return true
    })

    const previous = await textOrEmpty(pending)
    if (previous) {
      const run = JSON.parse(previous) as PendingRun
      const stage = stageFor(run.id)
      if (!run.publication) {
        // Older runs may have written their history, or committed the archive just before checkpointing.
        restorePublication(run, await textOrEmpty(path.join(options.outDir, 'runs', run.id + '.json')))
        if (!run.publication)
          restorePublication(run, await textOrEmpty(path.join(root, '.publication-state.json')), true)
        if (!run.publication && await indexWasPublished(run))
          run.publication = 'published'
      }
      if (run.publication || await commit(run)) await finishReport(run)
      if (run.tracksIndexRename) await fs.rm(pendingIndex, { force: true })
      await fs.rm(stage, { recursive: true, force: true })
    }
    for (const entry of await fs.readdir(work)) {
      if (/^stage-[a-f0-9-]{36}$/.test(entry))
        await fs.rm(stageFor(entry.slice(6)), { recursive: true, force: true })
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const run: PendingRun = {
        id: randomUUID(), sites: [...new Set(sites)], reports: [], startedAt: new Date().toISOString(),
        revision: await withArchiveLock(root, async () => {
          await recoverArchiveDeletion(root)
          return inputRevision()
        }),
      }
      const stage = stageFor(run.id)
      await fs.mkdir(stage)
      try {
        await preflight?.()
        run.reports = await crawlSites(run.sites, { ...options, archiveRoot: root, stageDir: stage })
      }
      catch (error) {
        run.error = error instanceof Error ? error.message : String(error)
        const summary = await textOrEmpty(path.join(stage, 'summary.json'))
        if (!summary) {
          await fs.rm(stageFor(run.id), { recursive: true, force: true })
          await logRun(run, 'failed', run.error)
          throw error
        }
        run.reports = JSON.parse(summary).sites
      }
      // Create the source before making the run replayable. Only a successful
      // index rename removes it while ready.json is outstanding.
      await fs.writeFile(pendingIndex, '')
      run.tracksIndexRename = true
      await writeAtomic(pending, JSON.stringify(run))
      let committed: boolean
      try { committed = await commit(run) }
      catch (error) {
        if (!run.publication && await indexWasPublished(run)) {
          run.publication = 'published'
          run.finishedAt = new Date().toISOString()
          await logRun(run, run.error ? 'partial' : 'published', run.error)
        }
        else if (!run.publication)
          await logRun(run, 'publish-failed', error instanceof Error ? error.message : String(error))
        throw error
      }
      if (committed) await finishReport(run)
      await fs.rm(pendingIndex, { force: true })
      await fs.rm(stage, { recursive: true, force: true })
      if (!committed) continue
      if (run.error) throw new Error(run.error)
      return run.reports
    }
    throw new Error('归档连续变化，未提交过期的抓取结果')
  })
}
