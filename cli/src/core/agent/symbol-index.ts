import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getInstantDevHome } from "../auth.js";
import { extractSymbols, symbolLanguage, symbolSchema, type CodeSymbol } from "./symbols.js";
import type { AgentWorkspace } from "./workspace.js";

const maxFileCount = 5000;
const maxReadBytes = 32 * 1024 * 1024;
const maxCacheBytes = 16 * 1024 * 1024;
const maxResults = 30;
const indexVersion = 1;

const entrySchema = z.object({
  path: z.string(),
  fingerprint: z.string(),
  sha256: z.string(),
  symbols: z.array(symbolSchema).max(1000),
  limited: z.boolean(),
});
const snapshotSchema = z.object({
  version: z.literal(indexVersion),
  root: z.string(),
  entries: z.array(entrySchema).max(maxFileCount),
});
type Entry = z.infer<typeof entrySchema>;

async function loadSnapshot(cachePath: string) {
  try {
    if ((await fs.stat(cachePath)).size > maxCacheBytes) return undefined;
    return snapshotSchema.parse(JSON.parse(await fs.readFile(cachePath, "utf8")));
  } catch {
    // The index is disposable. A stale, unreadable or incompatible cache is a miss.
    return undefined;
  }
}

async function saveSnapshot(cachePath: string, root: string, entries: Map<string, Entry>) {
  const header = `{"version":${indexVersion},"root":${JSON.stringify(root)},"entries":[`;
  const serialized: string[] = [];
  let size = Buffer.byteLength(header) + 2;
  for (const entry of [...entries.values()].reverse()) {
    if (serialized.length === maxFileCount) break;
    const line = JSON.stringify(entry);
    size += Buffer.byteLength(line) + 1;
    if (size > maxCacheBytes) break;
    serialized.push(line);
  }
  const data = header + serialized.reverse().join(",") + "]}";
  const temporary = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, cachePath);
  } catch {
    // A read-only home directory should not prevent symbol lookups.
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export async function findWorkspaceSymbols(
  workspace: AgentWorkspace,
  query: { name: string; prefix?: string; kind?: CodeSymbol["kind"] },
  extract = extractSymbols,
) {
  const prefix = query.prefix ?? "";
  const paths = (await workspace.files(prefix)).filter((file) => symbolLanguage(file));
  const root = await fs.realpath(workspace.root);
  const cachePath = path.join(getInstantDevHome(), "symbol-index", `${await workspace.repositoryIdentity()}.json`);
  const snapshot = await loadSnapshot(cachePath);
  const prior = new Map(snapshot?.entries.map((entry) => [entry.path, entry]));
  const currentPaths = new Set(paths);
  type Match = CodeSymbol & { path: string };
  const exact: Match[] = [];
  const startsWith: Match[] = [];
  const contains: Match[] = [];
  let matchCount = 0;
  const needle = query.name.toLowerCase();
  let readBytes = 0;
  let limited = paths.length > maxFileCount;
  let changed = false;

  for (const file of prior.keys()) {
    const inScope = !prefix || file === prefix || file.startsWith(prefix + "/");
    if (inScope && !currentPaths.has(file)) {
      prior.delete(file);
      changed = true;
    }
  }

  for (const file of paths.slice(0, maxFileCount)) {
    workspace.signal.throwIfAborted();
    const metadata = await workspace.sourceMetadata(file).catch(() => null);
    let entry = prior.get(file);
    if (!metadata) {
      if (prior.delete(file)) changed = true;
      continue;
    }
    if (!entry || snapshot?.root !== root || entry.fingerprint !== metadata.fingerprint) {
      if (readBytes + metadata.size > maxReadBytes) {
        limited = true;
        continue;
      }
      const source = await workspace.readText(file).catch(() => null);
      if (!source) {
        if (prior.delete(file)) changed = true;
        continue;
      }
      readBytes += source.size;
      const extracted = entry?.sha256 === source.sha256
        ? entry
        : await extract(symbolLanguage(file)!, source.text, workspace.signal);
      if (!extracted) {
        limited = true;
        if (prior.delete(file)) changed = true;
        continue;
      }
      entry = { path: file, sha256: source.sha256, fingerprint: source.fingerprint,
        symbols: extracted.symbols, limited: extracted.limited };
      prior.delete(file);
      prior.set(file, entry);
      changed = true;
    }
    limited ||= entry.limited;
    for (const symbol of entry.symbols) {
      const name = symbol.name.toLowerCase();
      if (!name.includes(needle) || (query.kind && symbol.kind !== query.kind)) continue;
      matchCount++;
      const bucket = name === needle ? exact : name.startsWith(needle) ? startsWith : contains;
      if (bucket.length < maxResults) bucket.push({ ...symbol, path: file });
    }
  }

  workspace.signal.throwIfAborted();
  if (changed) {
    // Metadata is worktree-specific. Entries from another worktree that were
    // outside this scan can still be reused by content hash after a fresh read.
    if (snapshot && snapshot.root !== root) {
      for (const entry of snapshot.entries) {
        if (prior.get(entry.path) === entry) entry.fingerprint = "";
      }
    }
    await saveSnapshot(cachePath, root, prior);
  }
  return { matches: [...exact, ...startsWith, ...contains].slice(0, maxResults), limited: limited || matchCount > maxResults };
}
