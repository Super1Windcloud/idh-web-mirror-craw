import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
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
  return { kept, removed, valid, unverified, mismatched, rewritten: false };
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

async function addDetailKeys(
  detailDir: string,
  site: string,
  keys: Map<string, Set<string>>,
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
    let saved: Record<string, unknown> | null;
    try {
      saved = savedPostResult(
        JSON.parse(await fs.readFile(path.join(detailDir, name), "utf8")),
      );
    } catch {
      continue;
    }
    const id = Number(match[1]);
    if (!saved || saved.id !== id) continue;
    const key = contentKey(saved);
    if (match[2] && match[2] !== key) continue;
    addKey(keys, site, id, key);
  }
}

async function addJsonlKeys(
  filePath: string,
  site: string,
  keys: Map<string, Set<string>>,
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
      addKey(keys, site, id, contentKey(saved));
    } catch {
      // ignore a truncated trailing line
    }
  }
}

export async function loadArchiveContentKeys(
  archiveDir: string,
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
    const siteDir = path.join(archiveDir, entry.name);
    await addDetailKeys(path.join(siteDir, "api", "posts"), entry.name, keys);
    await addJsonlKeys(path.join(siteDir, "posts.jsonl"), entry.name, keys);
  }
  return keys;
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

export async function pruneDeletedContentKeys(
  archiveDir: string,
): Promise<DeletedContentKeyAudit> {
  const filePath = path.join(archiveDir, DELETED_POSTS_FILE);
  const records = await readDeletedPostFile(filePath);
  const audit = auditDeletedContentKeys(
    records,
    await loadArchiveContentKeys(archiveDir),
  );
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
