import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { archiveRootFor, crawlDestination } from '../incremental/incremental.ts'

interface Row {
  site: string
  posts: number
  topics: number
  mediaFiles: number
  mediaBytes: number
  byTopic: Array<{ topic: string; posts: number }>
  byKind: Record<string, { files: number; bytes: number }>
}

async function readJsonl<T>(filePath: string): Promise<T[]> {
  try {
    const text = await fs.readFile(filePath, 'utf8')
    return text.split('\n').filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line) as T]
      }
      catch {
        return []
      }
    })
  }
  catch {
    return []
  }
}

async function walk(dir: string): Promise<Array<{ file: string; bytes: number }>> {
  const out: Array<{ file: string; bytes: number }> = []
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  }
  catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      out.push(...await walk(full))
    else if (entry.isFile() && !entry.name.endsWith('.part'))
      out.push({ file: full, bytes: (await fs.stat(full)).size })
  }
  return out
}

async function summarizeSite(baseDir: string, site: string): Promise<Row> {
  const posts = await readJsonl<{ topicId?: number; topicInfo?: { topicName?: string } }>(path.join(baseDir, 'posts.jsonl'))

  const topicNames = new Map<number, string>()
  for (const post of posts) {
    if (typeof post.topicId === 'number' && post.topicInfo?.topicName)
      topicNames.set(post.topicId, post.topicInfo.topicName)
  }
  const counts = new Map<number, number>()
  for (const post of posts) {
    if (typeof post.topicId === 'number')
      counts.set(post.topicId, (counts.get(post.topicId) ?? 0) + 1)
  }
  const byTopic = [...counts.entries()]
    .map(([id, n]) => ({ topic: `${id}:${topicNames.get(id) ?? '?'}`, posts: n }))
    .sort((a, b) => b.posts - a.posts)

  const mediaFiles = await walk(path.join(baseDir, 'media'))
  const byKind: Record<string, { files: number; bytes: number }> = {}
  for (const item of mediaFiles) {
    const ext = path.extname(item.file).toLowerCase() || 'none'
    byKind[ext] ??= { files: 0, bytes: 0 }
    byKind[ext].files++
    byKind[ext].bytes += item.bytes
  }

  return {
    site,
    posts: posts.length,
    topics: topicNames.size,
    mediaFiles: mediaFiles.length,
    mediaBytes: mediaFiles.reduce((sum, item) => sum + item.bytes, 0),
    byTopic,
    byKind,
  }
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function main(): Promise<void> {
  const outIndex = process.argv.indexOf('--out')
  const requested = outIndex >= 0 ? process.argv[outIndex + 1] : 'data'
  if (!requested)
    throw new Error('--out 需要指定统计目录')
  const { base, managed } = crawlDestination(requested)
  const outDir = managed ? archiveRootFor(base) : base
  const entries = await fs.readdir(outDir, { withFileTypes: true })
  const rows: Row[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.'))
      continue
    const siteDir = path.join(outDir, entry.name)
    const files = await fs.readdir(siteDir)
    if (files.includes('posts.jsonl') || files.includes('media') || files.includes('api'))
      rows.push(await summarizeSite(siteDir, entry.name))
  }

  for (const row of rows) {
    console.log(`\n=== ${row.site} ===`)
    console.log(`帖子: ${row.posts}  话题: ${row.topics}`)
    console.log(`媒体: ${row.mediaFiles} 个文件, ${mb(row.mediaBytes)}`)
    for (const [ext, info] of Object.entries(row.byKind).sort((a, b) => b[1].bytes - a[1].bytes))
      console.log(`  ${ext}: ${info.files} 个, ${mb(info.bytes)}`)
    console.log('帖子最多的话题:')
    for (const topic of row.byTopic.slice(0, 10))
      console.log(`  ${topic.topic}: ${topic.posts}`)
  }

  await fs.writeFile(path.join(outDir, 'stats.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), sites: rows }, null, 2)}\n`)
  console.log(`\n已写入 ${path.join(outDir, 'stats.json')}`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
