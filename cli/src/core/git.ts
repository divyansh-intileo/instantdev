import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import { maskSecrets } from "./masking.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const out = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return out === "true";
  } catch {
    return false;
  }
}

export async function isWorkingTreeDirty(cwd: string): Promise<boolean> {
  try {
    const out = await git(cwd, ["status", "--porcelain"]);
    return out.length > 0;
  } catch {
    return false;
  }
}

export async function getTreeHash(cwd: string): Promise<string> {
  try {
    return await git(cwd, ["rev-parse", "HEAD^{tree}"]);
  } catch {
    return "0".repeat(40);
  }
}

export async function getHeadCommit(cwd: string): Promise<string> {
  try {
    return await git(cwd, ["rev-parse", "HEAD"]);
  } catch {
    return "0".repeat(40);
  }
}

export async function createTaskWorktree(
  cwd: string,
  taskId: string,
  slug: string,
  worktreeDir: string,
  options: { disableHooks?: boolean } = {},
): Promise<{ branch: string; baseCommit: string; worktreeDir: string }> {
  const cleanSlug =
    slug
      .replace(/[^a-z0-9-]+/gi, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase()
      .slice(0, 32) || "task";
  const branch = `instantdev/${taskId.slice(-8)}-${cleanSlug}`;
  const baseCommit = await getHeadCommit(cwd);
  await fs.mkdir(path.dirname(worktreeDir), { recursive: true });
  await git(cwd, [...(options.disableHooks ? ["-c", "core.hooksPath=" + os.devNull] : []), "worktree", "add", "-b", branch, worktreeDir, "HEAD"]);
  return { branch, baseCommit, worktreeDir };
}

export async function removeTaskWorktree(cwd: string, worktreeDir: string): Promise<void> {
  await git(cwd, ["worktree", "remove", "--force", worktreeDir]).catch(() => {});
}

export interface GitFileStat {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  add: number;
  del: number;
}

export async function diffStatsSince(cwd: string, baseRef = "HEAD"): Promise<GitFileStat[]> {
  // Include untracked files so newly created files are tracked per-prompt
  await git(cwd, ["add", "-N", "."]).catch(() => {});
  const nameStatus = await git(cwd, ["diff", "--name-status", baseRef]).catch(() => "");
  const numstat = await git(cwd, ["diff", "--numstat", baseRef]).catch(() => "");
  const statusMap = new Map<string, "added" | "modified" | "deleted" | "renamed">();

  for (const line of nameStatus.split("\n").filter(Boolean)) {
    const [code, filePath] = line.split("\t");
    if (!code || !filePath) continue;
    if (code.startsWith("A")) statusMap.set(filePath, "added");
    else if (code.startsWith("D")) statusMap.set(filePath, "deleted");
    else if (code.startsWith("R")) statusMap.set(filePath, "renamed");
    else statusMap.set(filePath, "modified");
  }

  const stats: GitFileStat[] = [];
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [addStr, delStr, filePath] = line.split("\t");
    if (!filePath) continue;
    stats.push({
      path: filePath,
      status: statusMap.get(filePath) ?? "modified",
      add: addStr === "-" ? 0 : Number(addStr) || 0,
      del: delStr === "-" ? 0 : Number(delStr) || 0,
    });
  }
  return stats;
}

export async function diffPatchByFile(
  cwd: string,
  baseRef = "HEAD"
): Promise<Map<string, string>> {
  await git(cwd, ["add", "-N", "."]).catch(() => {});
  const raw = await git(cwd, ["diff", "--unified=3", baseRef]).catch(() => "");
  const map = new Map<string, string>();
  if (!raw) return map;

  const chunks = raw.split(/^diff --git /m).filter(Boolean);
  for (const chunk of chunks) {
    const firstLine = chunk.split("\n", 1)[0] ?? "";
    const match = firstLine.match(/b\/(.+)$/);
    const filePath = match?.[1]?.trim();
    if (!filePath) continue;
    const { masked } = maskSecrets(`diff --git ${chunk}`.slice(0, 8000));
    map.set(filePath, masked);
  }
  return map;
}

export async function commitWithPromptTrailer(
  cwd: string,
  message: string,
  promptId: string,
  options: { disableHooks?: boolean } = {},
): Promise<string | null> {
  const dirty = await isWorkingTreeDirty(cwd);
  if (!dirty) return null;
  await git(cwd, ["add", "-A"]);
  const subject = message.replace(/\s+/g, " ").trim().slice(0, 72) || "InstantDev prompt update";
  await git(cwd, [...(options.disableHooks ? ["-c", "core.hooksPath=" + os.devNull] : []), "commit", "-m", `${subject}\n\nInstantDev-Prompt: ${promptId}`]);
  return getHeadCommit(cwd);
}

export async function rollbackPromptCommit(
  cwd: string,
  promptId: string
): Promise<{ ok: boolean; revertedCommit?: string; error?: string }> {
  const sha = await git(cwd, [
    "log",
    `--grep=InstantDev-Prompt: ${promptId}`,
    "-n",
    "1",
    "--format=%H",
  ]).catch(() => "");
  if (!sha) {
    return { ok: false, error: `No commit found for InstantDev-Prompt: ${promptId}` };
  }
  try {
    await git(cwd, ["revert", "--no-edit", sha]);
    return { ok: true, revertedCommit: sha };
  } catch (err) {
    await git(cwd, ["revert", "--abort"]).catch(() => {});
    return {
      ok: false,
      error: `Rollback conflict on commit ${sha.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function pushBranch(
  cwd: string,
  branch: string,
  remote = "origin"
): Promise<{ ok: boolean; error?: string }> {
  try {
    await git(cwd, ["push", "-u", remote, branch]);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
