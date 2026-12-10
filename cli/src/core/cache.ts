import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getInstantDevHome } from "./auth.js";

export function computeCacheKey(params: {
  normalisedPrompt: string;
  contextManifestHash: string;
  repoTreeHash: string;
  modelId: string;
  policyVersion: number;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      `${params.normalisedPrompt}|${params.contextManifestHash}|${params.repoTreeHash}|${params.modelId}|${params.policyVersion}`
    )
    .digest("hex");
}

export interface CacheEntry {
  cacheKey: string;
  result: string;
  tokens: number;
  createdAt: string;
}

export async function getLocalCache(cacheKey: string): Promise<CacheEntry | null> {
  try {
    const file = path.join(getInstantDevHome(), "cache", `${cacheKey}.json`);
    const raw = await fs.readFile(file, "utf8");
    return JSON.parse(raw) as CacheEntry;
  } catch {
    return null;
  }
}

export async function setLocalCache(entry: CacheEntry): Promise<void> {
  const dir = path.join(getInstantDevHome(), "cache");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${entry.cacheKey}.json`), JSON.stringify(entry), "utf8");
}
