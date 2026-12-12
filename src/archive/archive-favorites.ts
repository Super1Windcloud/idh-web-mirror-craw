import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../shared/atomic-file.ts'
import { withArchiveLock } from './archive-lock.ts'

export const ARCHIVE_FAVORITES_FILE = 'favorites.json'
const SOURCE_KEY = /^[a-z0-9.-]+#(?:0|[1-9][0-9]{0,19})(?:#[0-9a-f]{16})?$/i
const IMPORT_KEY = /^[0-9a-f]{64}$/

interface FavoritesFile {
  version: 1
  keys: string[]
  legacyImports?: string[]
}

export type FavoriteAction = 'add' | 'remove' | 'import'

export function isFavoriteKeyList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(key => typeof key === 'string' && key.length <= 255 && SOURCE_KEY.test(key))
}

async function readFavoritesFile(file: string): Promise<FavoritesFile> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, keys: [] }
    throw error
  }
  const saved = JSON.parse(text) as Partial<FavoritesFile> | null
  if (saved?.version !== 1 || !isFavoriteKeyList(saved.keys) || (saved.legacyImports !== undefined
    && (!Array.isArray(saved.legacyImports) || !saved.legacyImports.every(key => typeof key === 'string' && IMPORT_KEY.test(key)))))
    throw new Error('Invalid favorites.json')
  return { version: 1, keys: saved.keys, ...(saved.legacyImports ? { legacyImports: saved.legacyImports } : {}) }
}

export async function readArchiveFavorites(root: string): Promise<string[]> {
  const saved = await readFavoritesFile(path.join(root, ARCHIVE_FAVORITES_FILE))
  return [...new Set(saved.keys)]
}

export async function updateArchiveFavorites(root: string, action: FavoriteAction, keys: string[]): Promise<string[]> {
  if (!keys.length) return readArchiveFavorites(root)
  const file = path.join(root, ARCHIVE_FAVORITES_FILE)
  return withArchiveLock(root, async () => {
    const saved = await readFavoritesFile(file)
    const current = new Set(saved.keys)
    const size = current.size
    let importChanged = false
    if (action === 'import') {
      const snapshot = JSON.stringify([...new Set(keys)].sort())
      const fingerprint = createHash('sha256').update(snapshot).digest('hex')
      const imports = saved.legacyImports ?? []
      if (imports.includes(fingerprint)) return [...current]
      saved.legacyImports = [...imports, fingerprint]
      importChanged = true
    }
    for (const key of keys) {
      if (action === 'remove') current.delete(key)
      else current.add(key)
    }
    saved.keys = [...current]
    if (current.size !== size || importChanged)
      await writeAtomic(file, JSON.stringify(saved, null, 2) + '\n')
    return saved.keys
  }, 20_000)
}
