import fs from 'node:fs/promises'
import path from 'node:path'
import { contentKey, DETAIL_NAME, savedPostResult } from './post-list-change.ts'

async function readDetail(dir: string, name: string) {
  const match = DETAIL_NAME.exec(name)
  if (!match) return
  const id = Number(match[1])
  const file = path.join(dir, name)
  const original = !match[2]
  let data
  try {
    data = JSON.parse(await fs.readFile(file, 'utf8'))
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    if (!(error instanceof SyntaxError)) throw error
    data = null
  }
  const post = savedPostResult(data)
  if (!post || post.id !== id || (data.code !== undefined && data.code !== 0))
    return { id, original, file, post: null }
  const key = contentKey(post)
  if (match[2] && match[2] !== key) return { id, original, file, post: null }
  return { id, original, file, post, key }
}

// Bound concurrent reads while keeping the directory order used to select duplicate versions.
export async function* readDetailFiles(dir: string) {
  const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[]
    throw error
  })
  for (let index = 0; index < names.length; index += 32) {
    const batch = await Promise.all(names.slice(index, index + 32).map(name => readDetail(dir, name)))
    for (const entry of batch) {
      if (entry) yield entry
    }
  }
}
