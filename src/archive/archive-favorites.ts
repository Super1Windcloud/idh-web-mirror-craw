import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../shared/atomic-file.ts'
import { withArchiveLock } from './archive-lock.ts'

export const ARCHIVE_FAVORITES_FILE = 'favorites.jsonl'
const LEGACY_FILE = 'favorites.json'
const IMPORTS_FILE = '.favorites-imports.json'
const SOURCE_KEY = /^[a-z0-9.-]+#(?:0|[1-9][0-9]{0,19})(?:#[0-9a-f]{16})?$/i
const IMPORT_KEY = /^[0-9a-f]{64}$/

interface Favorite {
  site: string
  id: number | string
  contentKey?: string
  favoritedAt: string | null
  friendAdded?: boolean
}

type Favorites = Map<string, Favorite>
export type FavoriteAction = 'add' | 'remove' | 'import' | 'markFriend' | 'unmarkFriend'

function validKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= 255 && SOURCE_KEY.test(key)
}

export function isFavoriteKeyList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(validKey)
}

function fromKey(key: string, favoritedAt: string | null): Favorite {
  if (!validKey(key)) throw new Error('Invalid favorite key')
  const [site, rawId, contentKey] = key.split('#')
  // Legacy keys allow up to 20 digits. Avoid rounding IDs outside the JS safe integer range.
  const id = Number.isSafeInteger(Number(rawId)) ? Number(rawId) : rawId
  return { site, id, ...(contentKey ? { contentKey } : {}), favoritedAt }
}

function parseRows(text: string): Favorites {
  const rows: Favorites = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const row = JSON.parse(line) as Partial<Favorite> | null
    if (!row || typeof row.site !== 'string' || !/^[a-z0-9.-]+$/i.test(row.site)
      || !(Number.isSafeInteger(row.id) || (typeof row.id === 'string' && /^\d+$/.test(row.id)))
      || (row.contentKey !== undefined && (typeof row.contentKey !== 'string' || !/^[0-9a-f]{16}$/i.test(row.contentKey)))
      || (row.friendAdded !== undefined && typeof row.friendAdded !== 'boolean')
      || (row.favoritedAt !== null && typeof row.favoritedAt !== 'string'))
      throw new Error('Invalid favorites.jsonl record')
    const key = row.site + '#' + row.id + (row.contentKey ? '#' + row.contentKey : '')
    if (!rows.has(key)) {
      const favorite = fromKey(key, row.favoritedAt)
      if (row.friendAdded) favorite.friendAdded = true
      rows.set(key, favorite)
    }
  }
  return rows
}

function saveRows(root: string, rows: Favorites): Promise<void> {
  const lines = [...rows.values()].map(row => JSON.stringify(row) + '\n')
  return writeAtomic(path.join(root, ARCHIVE_FAVORITES_FILE), lines.join(''))
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function importHistory(value: unknown): Set<string> {
  if (!Array.isArray(value) || !value.every(key => typeof key === 'string' && IMPORT_KEY.test(key)))
    throw new Error('Invalid favorite import history')
  return new Set(value)
}

function parseLegacy(text: string): { rows: Favorites; imports: Set<string> } {
  const saved = JSON.parse(text) as { version?: number; keys?: unknown; legacyImports?: unknown } | null
  if (saved?.version !== 1 || !isFavoriteKeyList(saved.keys)) throw new Error('Invalid favorites.json')
  const rows: Favorites = new Map()
  for (const key of saved.keys) rows.set(key, fromKey(key, null))
  return { rows, imports: importHistory(saved.legacyImports ?? []) }
}

// Called under the archive lock. Even a zero-byte JSONL file is authoritative after migration.
async function loadOrMigrate(root: string): Promise<Favorites> {
  const text = await readOptional(path.join(root, ARCHIVE_FAVORITES_FILE))
  if (text !== undefined) return parseRows(text)
  const legacy = path.join(root, LEGACY_FILE)
  const original = await readOptional(legacy)
  if (original === undefined) return new Map()
  const { rows, imports } = parseLegacy(original)
  if (imports.size)
    await writeAtomic(path.join(root, IMPORTS_FILE), JSON.stringify([...imports]) + '\n')
  await saveRows(root, rows)
  if (await readOptional(legacy + '.bak') === undefined)
    await fs.rename(legacy, legacy + '.bak')
  return rows
}

interface FavoriteSnapshot {
  keys: string[]
  times: (number | null)[]
  friendKeys: string[]
}

function newestFirst(rows: Favorites): FavoriteSnapshot {
  const sorted = [...rows].map(([key, row]) => {
    const time = row.favoritedAt ? Date.parse(row.favoritedAt) : NaN
    return { key, time: Number.isFinite(time) ? time : -Infinity }
  }).sort((a, b) => b.time - a.time)
  return {
    keys: sorted.map(row => row.key),
    times: sorted.map(row => Number.isFinite(row.time) ? row.time : null),
    friendKeys: sorted.filter(({ key }) => rows.get(key)?.friendAdded).map(row => row.key),
  }
}

export async function readArchiveFavorites(root: string): Promise<FavoriteSnapshot> {
  const text = await readOptional(path.join(root, ARCHIVE_FAVORITES_FILE))
  if (text !== undefined) return newestFirst(parseRows(text))
  return withArchiveLock(root, async () => newestFirst(await loadOrMigrate(root)), 20_000)
}

export async function updateArchiveFavorites(root: string, action: FavoriteAction, keys: string[]): Promise<FavoriteSnapshot> {
  if (!keys.length) return readArchiveFavorites(root)
  if (!isFavoriteKeyList(keys)) throw new Error('Invalid favorite keys')
  const additions: Favorites = new Map()
  const time = action === 'add' ? new Date().toISOString() : null
  for (const key of keys) additions.set(key, fromKey(key, time))
  return applyFavorites(root, action, additions)
}

export async function restoreArchiveFavorites(root: string, text: string): Promise<FavoriteSnapshot> {
  const first = text.trimStart().split(/\r?\n/, 1)[0]
  const rows = first === '{' || /^\{\s*"(?:version|keys|legacyImports)"\s*:/.test(first)
    ? parseLegacy(text).rows
    : parseRows(text)
  return applyFavorites(root, 'add', rows)
}

async function applyFavorites(root: string, action: FavoriteAction, incoming: Favorites): Promise<FavoriteSnapshot> {
  return withArchiveLock(root, async () => {
    const rows = await loadOrMigrate(root)
    const size = rows.size
    let friendChanged = false
    const importsFile = path.join(root, IMPORTS_FILE)
    let imports: Set<string> | undefined
    if (action === 'import') {
      const snapshot = JSON.stringify([...incoming.keys()].sort())
      const fingerprint = createHash('sha256').update(snapshot).digest('hex')
      imports = importHistory(JSON.parse(await readOptional(importsFile) ?? '[]'))
      if (imports.has(fingerprint)) return newestFirst(rows)
      imports.add(fingerprint)
    }
    for (const [key, row] of incoming) {
      if (action === 'remove') rows.delete(key)
      else if (action === 'markFriend' || action === 'unmarkFriend') {
        const current = rows.get(key)
        const checked = action === 'markFriend'
        if (!current || Boolean(current.friendAdded) === checked) continue
        if (checked) current.friendAdded = true
        else delete current.friendAdded
        friendChanged = true
      }
      else if (!rows.has(key)) rows.set(key, row)
    }
    if (friendChanged || rows.size !== size) await saveRows(root, rows)
    if (imports) await writeAtomic(importsFile, JSON.stringify([...imports]) + '\n')
    return newestFirst(rows)
  }, 20_000)
}
