import { writeAtomic } from '../shared/atomic-file.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { withArchiveLock } from '../archive/archive-lock.ts'
import { PENDING_ARCHIVE_INDEX, publishIncrementalArchive, recoverArchiveDeletion } from '../archive/archive.ts'
import { crawlSites, type CrawlOptions, type SiteReport } from '../crawler/crawler.ts'
import { crawlWorkDir, installSiteFiles, textOrEmpty } from '../crawler/staged-files.ts'
import { pinArchiveRoot } from './incremental.ts'
import { archiveInputRevision, fileStamp } from '../archive/publication-stamp.ts'

interface PendingRun {
  full?: boolean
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

function completionStatus(run: PendingRun): string {
  if (!run.publication) throw new Error('Missing publication result')
  return run.error || run.reports.some(site => site.failures?.length || site.postsFailed || site.media?.failed)
    ? 'partial' : run.publication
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
  const work = crawlWorkDir(root)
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
  const inputRevision = () => archiveInputRevision(options.outDir, root)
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
      await logRun(run, completionStatus(run), run.error)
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
        if (await fileStamp(directory) !== '-') await installSiteFiles(directory, path.join(root, site), run.full ? 'full' : 'incremental')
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
        full: !options.incremental,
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
          await logRun(run, completionStatus(run), run.error)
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
