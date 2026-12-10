import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { ARCHIVE_LOCK_FILE, withArchiveLock } from '../src/archive/archive-lock.ts'

test('withArchiveLock runs the body and deletes the lock', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-lock-'))
  try {
    let ran = false
    await withArchiveLock(root, async () => {
      ran = true
      const text = await fs.readFile(path.join(root, ARCHIVE_LOCK_FILE), 'utf8')
      expect(JSON.parse(text).pid).toBe(process.pid)
    }, 2_000)
    expect(ran).toBe(true)
    await expect(fs.access(path.join(root, ARCHIVE_LOCK_FILE))).rejects.toThrow()
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('withArchiveLock takes over a lock whose process is gone', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-lock-stale-'))
  try {
    await fs.writeFile(path.join(root, ARCHIVE_LOCK_FILE), JSON.stringify({ pid: 2147483646, at: '2026-12-10T00:00:00.000Z' }))
    let ran = false
    await withArchiveLock(root, async () => {
      ran = true
    }, 2_000)
    expect(ran).toBe(true)
    await expect(fs.access(path.join(root, ARCHIVE_LOCK_FILE))).rejects.toThrow()
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('withArchiveLock reports a live writer instead of waiting out the crawl', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-lock-live-'))
  try {
    await fs.writeFile(path.join(root, ARCHIVE_LOCK_FILE), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    await expect(withArchiveLock(root, async () => {}, 300)).rejects.toThrow('归档正在写入，请稍后再试')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
