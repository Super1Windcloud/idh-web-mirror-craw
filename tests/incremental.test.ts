import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { findLocalPostIds, writeIfAbsent } from '../src/incremental.ts'

test('findLocalPostIds reads archive details and merged rows without other hosts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-'))
  try {
    const detail = path.join(root, 'authenticated', 'idh166.com', 'api', 'posts')
    await fs.mkdir(detail, { recursive: true })
    await fs.writeFile(path.join(detail, 'post_5.json'), '{"id":5}')
    await fs.mkdir(path.join(root, 'idh166.com', 'api', 'posts'), { recursive: true })
    await fs.writeFile(path.join(root, 'idh166.com', 'api', 'posts', 'post_6.json'), '{"id":6}')
    await fs.writeFile(path.join(root, 'authenticated', 'posts-merged.jsonl'), [
      JSON.stringify({ site: 'idh166.com', id: 8 }),
      JSON.stringify({ site: 'yq141.com', id: 9 }),
    ].join('\n') + '\n')
    await fs.writeFile(path.join(root, 'idh166.com', 'posts.jsonl'), `${JSON.stringify({ id: 7 })}\n`)
    const ids = await findLocalPostIds(root, 'IDH166.com')
    expect([...ids].sort((a, b) => a - b)).toEqual([5, 6, 7, 8])
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('writeIfAbsent creates a missing file and leaves an existing file unchanged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incremental-write-'))
  try {
    const file = path.join(root, 'nested', 'post.json')
    expect(await writeIfAbsent(file, 'first')).toBe(true)
    expect(await writeIfAbsent(file, 'second')).toBe(false)
    expect(await fs.readFile(file, 'utf8')).toBe('first')
  }
  finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
