import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ContinuationPack } from "@instantdev/shared";
import { isExcludedSecretFile, maskSecrets } from "./masking.js";

export interface ContextManifestEntry {
  path: string;
  sha256: string;
  bytes: number;
  estimatedTokens: number;
}

export interface ChatTurn {
  user: string;
  assistant: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export async function buildContextManifest(
  repoRoot: string,
  relPaths: string[]
): Promise<{ manifest: ContextManifestEntry[]; manifestHash: string; totalTokens: number }> {
  const manifest: ContextManifestEntry[] = [];
  let totalTokens = 0;

  for (const rel of relPaths.sort()) {
    if (isExcludedSecretFile(rel)) continue;
    const abs = path.join(repoRoot, rel);
    try {
      const content = await fs.readFile(abs);
      const sha256 = crypto.createHash("sha256").update(content).digest("hex");
      const estimatedTokens = Math.ceil(content.length / 4);
      totalTokens += estimatedTokens;
      manifest.push({ path: rel, sha256, bytes: content.length, estimatedTokens });
    } catch {
      // skip unreadable files
    }
  }

  const manifestHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex");

  return { manifest, manifestHash, totalTokens };
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".instantdev",
  "coverage",
  ".turbo",
]);

const SKIP_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".lock",
  ".zip",
  ".tar",
  ".gz",
  ".woff",
  ".woff2",
  ".map",
]);

async function walkWorkspaceFiles(
  root: string,
  dir: string,
  out: string[],
  limit = 400
): Promise<void> {
  if (out.length >= limit) return;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    if (out.length >= limit) return;
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      await walkWorkspaceFiles(root, path.join(dir, ent.name), out, limit);
    } else if (ent.isFile()) {
      const rel = path.relative(root, path.join(dir, ent.name)).replace(/\\/g, "/");
      const ext = path.extname(ent.name).toLowerCase();
      if (isExcludedSecretFile(rel) || SKIP_EXTS.has(ext) || ent.name.endsWith("-lock.yaml")) {
        continue;
      }
      out.push(rel);
    }
  }
}

export async function collectWorkspaceContext(
  repoRoot: string,
  promptText: string,
  opts: { maxFiles?: number; maxChars?: number } = {}
): Promise<{
  workspaceContext: string;
  selectedFiles: string[];
  manifest: ContextManifestEntry[];
  manifestHash: string;
  estimatedFullTokens: number;
  sentTokens: number;
  pruningSavedTokens: number;
}> {
  const allFiles: string[] = [];
  await walkWorkspaceFiles(repoRoot, repoRoot, allFiles, 400);
  allFiles.sort();

  const keywords = Array.from(
    new Set(
      promptText
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3)
    )
  );

  const scored = allFiles.map((rel) => {
    const lower = rel.toLowerCase();
    let score = 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) score += 10;
    }
    if (rel === "package.json" || rel === "README.md") score += 2;
    if (lower.includes("/src/") || lower.startsWith("src/")) score += 1;
    return { rel, score };
  });

  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const maxFiles = opts.maxFiles ?? 6;
  const maxChars = opts.maxChars ?? 24_000;
  const picked = scored.slice(0, maxFiles).map((s) => s.rel);

  const manifest: ContextManifestEntry[] = [];
  const fileSections: string[] = [];
  let usedChars = 0;
  let estimatedFullTokens = 0;

  for (const rel of allFiles) {
    const st = await fs.stat(path.join(repoRoot, rel)).catch(() => null);
    if (st) estimatedFullTokens += Math.ceil(Math.min(st.size, 50_000) / 4);
  }

  for (const rel of picked) {
    if (usedChars >= maxChars) break;
    const raw = await fs.readFile(path.join(repoRoot, rel), "utf8").catch(() => null);
    if (raw === null) continue;
    const { masked } = maskSecrets(raw);
    const budgetLeft = maxChars - usedChars;
    const snippet = masked.length > budgetLeft ? masked.slice(0, budgetLeft) + "\n...[truncated]" : masked;
    usedChars += snippet.length;

    const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
    manifest.push({
      path: rel,
      sha256,
      bytes: Buffer.byteLength(raw),
      estimatedTokens: Math.ceil(snippet.length / 4),
    });
    fileSections.push(`--- ${rel} ---\n${snippet}`);
  }

  const treeBlock = `[Workspace: ${path.basename(repoRoot)} | ${allFiles.length} files]\n${allFiles.slice(0, 80).join("\n")}${allFiles.length > 80 ? `\n...(${allFiles.length - 80} more)` : ""}`;
  const workspaceContext =
    fileSections.length > 0
      ? `${treeBlock}\n\n[Selected Relevant Files]\n${fileSections.join("\n\n")}`
      : treeBlock;

  const sentTokens = estimateTokens(workspaceContext);
  const manifestHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex");

  return {
    workspaceContext,
    selectedFiles: manifest.map((m) => m.path),
    manifest,
    manifestHash,
    estimatedFullTokens: Math.max(estimatedFullTokens, sentTokens),
    sentTokens,
    pruningSavedTokens: Math.max(0, estimatedFullTokens - sentTokens),
  };
}

export function shouldCheckpoint(usedTokens: number, contextWindow: number): boolean {
  return usedTokens / contextWindow >= 0.7;
}

export function shouldRollover(usedTokens: number, contextWindow: number): boolean {
  return usedTokens / contextWindow >= 0.85;
}

export function buildContinuationPack(params: {
  taskId: string;
  attempt: number;
  model: string;
  decisions: string[];
  verifiedWork: string[];
  openItems: string[];
  fileHashes: Record<string, string>;
  summary: string;
}): ContinuationPack {
  return {
    taskId: params.taskId,
    attempt: params.attempt,
    createdAt: new Date().toISOString(),
    model: params.model,
    decisions: params.decisions,
    verifiedWork: params.verifiedWork,
    openItems: params.openItems,
    fileHashes: params.fileHashes,
    summary: params.summary,
  };
}

export class RollingHistoryManager {
  private allTurns: ChatTurn[] = [];
  private activeTurns: ChatTurn[] = [];
  private rollingSummary = "";
  private continuationPack: ContinuationPack | null = null;
  private totalUsedTokens = 0;
  private attempt = 1;
  private checkpointedThisAttempt = false;

  constructor(private readonly maxRecentTurns = 4) {}

  getAttempt(): number {
    return this.attempt;
  }

  getUsedTokens(): number {
    return this.totalUsedTokens;
  }

  getContinuationPack(): ContinuationPack | null {
    return this.continuationPack;
  }

  private foldTurnToSummary(turn: ChatTurn): string {
    const u = turn.user.replace(/\s+/g, " ").slice(0, 160);
    const a = turn.assistant.replace(/\s+/g, " ").slice(0, 160);
    return `- User: ${u} -> Assistant: ${a}`;
  }

  getContextForPrompt(): {
    systemContext: string;
    recentTurns: ChatTurn[];
    pruningSavedTokens: number;
    summaryHash: string;
  } {
    while (this.activeTurns.length > this.maxRecentTurns) {
      const oldest = this.activeTurns.shift()!;
      const line = this.foldTurnToSummary(oldest);
      this.rollingSummary = this.rollingSummary ? `${this.rollingSummary}\n${line}` : line;
      if (this.rollingSummary.length > 4000) {
        this.rollingSummary = this.rollingSummary.slice(-4000);
      }
    }

    const parts: string[] = [];
    if (this.continuationPack) {
      parts.push(`[Continuation Pack #${this.continuationPack.attempt}]\n${this.continuationPack.summary}`);
    }
    if (this.rollingSummary) {
      parts.push(`[Earlier Conversation Summary]\n${this.rollingSummary}`);
    }
    const systemContext = parts.join("\n\n");

    const fullTokens = this.allTurns.reduce(
      (sum, t) => sum + estimateTokens(t.user) + estimateTokens(t.assistant),
      0
    );
    const sentTokens =
      estimateTokens(systemContext) +
      this.activeTurns.reduce(
        (sum, t) => sum + estimateTokens(t.user) + estimateTokens(t.assistant),
        0
      );

    const pruningSavedTokens = Math.max(0, fullTokens - sentTokens);
    const summaryHash = crypto
      .createHash("sha256")
      .update(systemContext + JSON.stringify(this.activeTurns))
      .digest("hex");

    return {
      systemContext,
      recentTurns: [...this.activeTurns],
      pruningSavedTokens,
      summaryHash,
    };
  }

  recordTurn(userMasked: string, assistantMasked: string, tokensUsed: number): void {
    const turn = { user: userMasked, assistant: assistantMasked };
    this.allTurns.push(turn);
    this.activeTurns.push(turn);
    this.totalUsedTokens += tokensUsed;
  }

  private buildSummaryFromState(): string {
    const lines = this.activeTurns.map((t) => this.foldTurnToSummary(t));
    return [this.continuationPack?.summary, this.rollingSummary, ...lines]
      .filter(Boolean)
      .join("\n");
  }

  checkAndRollover(
    taskId: string,
    model: string,
    contextWindow: number
  ): { event: "none" | "checkpoint" | "rollover"; pack?: ContinuationPack; savedTokens: number } {
    if (shouldRollover(this.totalUsedTokens, contextWindow)) {
      const beforeTokens = this.totalUsedTokens;
      const summary = this.buildSummaryFromState();
      this.attempt += 1;
      this.continuationPack = buildContinuationPack({
        taskId,
        attempt: this.attempt,
        model,
        decisions: [],
        verifiedWork: [],
        openItems: [],
        fileHashes: {},
        summary,
      });
      this.rollingSummary = "";
      this.activeTurns = [];
      this.checkpointedThisAttempt = false;
      this.totalUsedTokens = estimateTokens(summary);
      return {
        event: "rollover",
        pack: this.continuationPack,
        savedTokens: Math.max(0, beforeTokens - this.totalUsedTokens),
      };
    }

    if (!this.checkpointedThisAttempt && shouldCheckpoint(this.totalUsedTokens, contextWindow)) {
      this.checkpointedThisAttempt = true;
      const pack = buildContinuationPack({
        taskId,
        attempt: this.attempt,
        model,
        decisions: [],
        verifiedWork: [],
        openItems: [],
        fileHashes: {},
        summary: this.buildSummaryFromState(),
      });
      return { event: "checkpoint", pack, savedTokens: 0 };
    }

    return { event: "none", savedTokens: 0 };
  }

  rolloverForModelSwitch(taskId: string, newModel: string): {
    pack: ContinuationPack;
    savedTokens: number;
  } {
    const beforeTokens = this.allTurns.reduce(
      (sum, t) => sum + estimateTokens(t.user) + estimateTokens(t.assistant),
      0
    );
    const summary = this.buildSummaryFromState();
    this.attempt += 1;
    this.continuationPack = buildContinuationPack({
      taskId,
      attempt: this.attempt,
      model: newModel,
      decisions: [`Switched model to ${newModel}`],
      verifiedWork: [],
      openItems: [],
      fileHashes: {},
      summary,
    });
    this.rollingSummary = "";
    this.activeTurns = [];
    this.checkpointedThisAttempt = false;
    this.totalUsedTokens = estimateTokens(summary);
    return {
      pack: this.continuationPack,
      savedTokens: Math.max(0, beforeTokens - this.totalUsedTokens),
    };
  }
}
