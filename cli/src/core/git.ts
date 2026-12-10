import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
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
  worktreeDir: string
): Promise<{ branch: string; baseCommit: string }> {
  const branch = `instantdev/${taskId.slice(-8)}-${slug.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`;
  const baseCommit = await getHeadCommit(cwd);
  await git(cwd, ["worktree", "add", "-b", branch, worktreeDir, "HEAD"]);
  return { branch, baseCommit };
}

export interface GitFileStat {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  add: number;
  del: number;
}

export async function diffStatsSince(cwd: string, baseRef = "HEAD"): Promise<GitFileStat[]> {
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

export async function commitWithPromptTrailer(
  cwd: string,
  message: string,
  promptId: string
): Promise<string> {
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["commit", "-m", `${message}\n\nInstantDev-Prompt: ${promptId}`]);
  return getHeadCommit(cwd);
}
