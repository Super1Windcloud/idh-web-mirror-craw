import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../shared/atomic-file.ts";
import {
  DELETED_POSTS_FILE,
  readDeletedPostFile,
  type DeletedPost,
} from "./deleted-posts.ts";
import {
  contentKey,
  DETAIL_NAME,
  savedPostResult,
} from "./post-list-change.ts";

export interface DeletedContentKeyAudit {
  kept: DeletedPost[];
  removed: DeletedPost[];
  valid: number;
  unverified: number;
  mismatched: number;
  rewritten: boolean;
  detailCopies: number;
  jsonlCopies: number;
}

export function archiveContentIdentity(site: string, id: number): string {
  return `${site.toLowerCase()}#${id}`;
}

/** 用本地详情和 posts.jsonl 重算指纹。对得上算有效，没有对照样本则保留原指纹，对不上也保留。 */
export function auditDeletedContentKeys(
  records: readonly DeletedPost[],
  contentKeys: ReadonlyMap<string, ReadonlySet<string>>,
): DeletedContentKeyAudit {
  const kept: DeletedPost[] = [];
  const removed: DeletedPost[] = [];
  let valid = 0;
  let unverified = 0;
  let mismatched = 0;
  for (const record of records) {
    if (!record.contentKey) {
      removed.push(record);
      continue;
    }
    const known = contentKeys.get(
      archiveContentIdentity(record.site, record.id),
    );
    if (!known || known.size === 0) unverified++;
    else if (known.has(record.contentKey)) valid++;
    else mismatched++;
    kept.push(record);
  }
  return {
    kept,
    removed,
    valid,
    unverified,
    mismatched,
    rewritten: false,
    detailCopies: 0,
    jsonlCopies: 0,
  };
}

function addKey(
  keys: Map<string, Set<string>>,
  site: string,
  id: number,
  key: string,
): void {
  const identity = archiveContentIdentity(site, id);
  const set = keys.get(identity) ?? new Set<string>();
  set.add(key);
  keys.set(identity, set);
}

interface TombstoneSelection {
  sites: ReadonlySet<string>;
  keys: ReadonlyMap<string, ReadonlySet<string>>;
  matchingDetails: Array<{ file: string; id: number; key: string }>;
}

async function readDetailKey(
  file: string,
  id: number,
  version?: string,
): Promise<string | undefined> {
  let saved: Record<string, unknown> | null;
  try {
    saved = savedPostResult(JSON.parse(await fs.readFile(file, "utf8")));
  } catch {
    return;
  }
  if (!saved || saved.id !== id) return;
  const key = contentKey(saved);
  if (!version || version === key) return key;
}

async function addDetailKeys(
  detailDir: string,
  site: string,
  keys: Map<string, Set<string>>,
  selection?: TombstoneSelection,
): Promise<void> {
  let names: string[] = [];
  try {
    names = await fs.readdir(detailDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  for (const name of names) {
    const match = DETAIL_NAME.exec(name);
    if (!match) continue;
    const id = Number(match[1]);
    const expected = selection?.keys.get(archiveContentIdentity(site, id));
    if (selection && !expected) continue;
    const file = path.join(detailDir, name);
    const key = await readDetailKey(file, id, match[2]);
    if (!key) continue;
    addKey(keys, site, id, key);
    if (expected?.has(key)) selection?.matchingDetails.push({ file, id, key });
  }
}

async function addJsonlKeys(
  filePath: string,
  site: string,
  keys: Map<string, Set<string>>,
  selection?: TombstoneSelection,
): Promise<void> {
  let text = "";
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const saved = savedPostResult(JSON.parse(line));
      const id = saved?.id;
      if (!saved || typeof id !== "number") continue;
      if (selection && !selection.keys.has(archiveContentIdentity(site, id))) continue;
      addKey(keys, site, id, contentKey(saved));
    } catch {
      // ignore a truncated trailing line
    }
  }
}

async function collectArchiveContentKeys(
  archiveDir: string,
  selection?: TombstoneSelection,
): Promise<Map<string, Set<string>>> {
  const keys = new Map<string, Set<string>>();
  let entries: Dirent[] = [];
  try {
    entries = await fs.readdir(archiveDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return keys;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (selection && !selection.sites.has(entry.name.toLowerCase())) continue;
    const siteDir = path.join(archiveDir, entry.name);
    await addDetailKeys(path.join(siteDir, "api", "posts"), entry.name, keys, selection);
    await addJsonlKeys(path.join(siteDir, "posts.jsonl"), entry.name, keys, selection);
  }
  return keys;
}

export function loadArchiveContentKeys(archiveDir: string): Promise<Map<string, Set<string>>> {
  return collectArchiveContentKeys(archiveDir);
}

async function replaceFile(filePath: string, text: string): Promise<void> {
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, text);
  try {
    await fs.rename(temporary, filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EEXIST") {
      await fs.rm(temporary, { force: true });
      throw error;
    }
    await fs.rm(filePath, { force: true });
    await fs.rename(temporary, filePath);
  }
}

function tombstoneKeys(
  records: readonly Pick<DeletedPost, "site" | "id" | "contentKey">[],
): Map<string, Set<string>> {
  const keys = new Map<string, Set<string>>();
  for (const record of records) {
    if (!record.contentKey) continue;
    const identity = archiveContentIdentity(record.site, record.id);
    const set = keys.get(identity) ?? new Set<string>();
    set.add(record.contentKey);
    keys.set(identity, set);
  }
  return keys;
}

function insideArchive(archiveDir: string, candidate: string): string {
  const root = path.resolve(archiveDir);
  const resolved = path.resolve(candidate);
  const relative = path.relative(root, resolved);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error("Refusing to touch a path outside the archive");
  return resolved;
}

async function removeMatchingJsonl(
  archiveDir: string,
  filePath: string,
  site: string,
  keys: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<number> {
  let text = "";
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return 0;
  }
  const kept: string[] = [];
  let removed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let drop = false;
    try {
      const saved = savedPostResult(JSON.parse(line));
      const id = saved?.id;
      if (
        saved &&
        typeof id === "number" &&
        keys.get(archiveContentIdentity(site, id))?.has(contentKey(saved))
      )
        drop = true;
    } catch {
      drop = false;
    }
    if (drop) removed++;
    else kept.push(line);
  }
  if (removed === 0) return 0;
  await writeAtomic(
    insideArchive(archiveDir, filePath),
    kept.length === 0 ? "" : `${kept.join("\n")}\n`,
  );
  return removed;
}

export async function pruneDeletedPostRows(
  archiveDir: string,
  records: readonly Pick<DeletedPost, "site" | "id" | "contentKey">[],
): Promise<number> {
  const keys = tombstoneKeys(records);
  let removed = 0;
  for (const site of new Set(records.filter(record => record.contentKey).map(record => record.site.toLowerCase()))) {
    removed += await removeMatchingJsonl(
      archiveDir,
      insideArchive(archiveDir, path.join(archiveDir, site, "posts.jsonl")),
      site,
      keys,
    );
  }
  return removed;
}

export async function pruneDeletedContentKeys(
  archiveDir: string,
): Promise<DeletedContentKeyAudit> {
  const filePath = path.join(archiveDir, DELETED_POSTS_FILE);
  const records = await readDeletedPostFile(filePath);
  const selection: TombstoneSelection = {
    sites: new Set(records.filter(record => record.contentKey).map(record => record.site.toLowerCase())),
    keys: tombstoneKeys(records),
    matchingDetails: [],
  };
  const known = selection.keys.size ? await collectArchiveContentKeys(archiveDir, selection) : new Map<string, Set<string>>();
  const audit = auditDeletedContentKeys(records, known);
  for (const { file, id, key } of selection.matchingDetails) {
    // Recheck confirmed copies at removal time, including a file replaced since the audit.
    if (await readDetailKey(file, id, key) !== key) continue;
    await fs.rm(insideArchive(archiveDir, file));
    audit.detailCopies++;
  }
  audit.jsonlCopies = await pruneDeletedPostRows(archiveDir, audit.kept);
  if (audit.removed.length === 0) return audit;
  const lines = audit.kept.map((post) =>
    JSON.stringify({
      site: post.site,
      id: post.id,
      contentKey: post.contentKey,
      deletedAt: post.deletedAt,
    }),
  );
  await replaceFile(
    filePath,
    lines.length === 0 ? "" : `${lines.join("\n")}\n`,
  );
  return { ...audit, rewritten: true };
}
