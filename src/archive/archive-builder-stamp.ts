import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const builderFiles = [
  'archive.ts',
  'deleted-residue.ts',
  'content-similarity.ts',
  '../crawler/crawler.ts',
  '../crawler/list-response.ts',
  '../posts/detail-files.ts',
  '../crawler/staged-files.ts',
  '../posts/deleted-posts.ts',
  '../posts/post-list-change.ts',
  '../posts/deleted-content-key.ts',
  'publication-stamp.ts',
  'archive-template.html',
] as const

export class ArchiveBuilderStaleError extends Error {
  constructor() {
    super('档案生成代码已更新，当前服务仍是启动时的旧进程，已拒绝重写页面。请重新运行 npm run server 后再删除。')
    this.name = 'ArchiveBuilderStaleError'
  }
}

export function readArchiveBuilderStamp(): string {
  const hash = createHash('sha256')
  for (const name of builderFiles) {
    hash.update(name)
    hash.update('\0')
    hash.update(readFileSync(new URL(name, import.meta.url)))
  }
  return hash.digest('hex')
}

export function assertMatchingStamp(loaded: string, current: string): void {
  if (loaded !== current)
    throw new ArchiveBuilderStaleError()
}

export const archiveBuilderStamp = {
  loaded: readArchiveBuilderStamp(),
  read: readArchiveBuilderStamp,
  assertCurrent(): void {
    assertMatchingStamp(this.loaded, this.read())
  },
}
