import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { maskSecrets } from "../masking.js";
import type { AgentWorkspace } from "./workspace.js";

const exec = promisify(execFile);
const resultLimit = 20;

async function matchingPaths(
  workspace: AgentWorkspace,
  files: string[],
  query: string,
  run: typeof exec,
): Promise<Set<string> | undefined> {
  // Explicit files keep ripgrep inside the Git inventory. Prefix each path to
  // make leading dashes, colons, and the special stdin path ordinary filenames.
  const paths = files.map((file) => "./" + file);
  try {
    const { stdout } = await run("rg", [
      "--no-config", "--fixed-strings", "--ignore-case", "--files-with-matches",
      "--null", "--max-filesize", "256K", "-e", query, "--", ...paths,
    ], { cwd: workspace.root, signal: workspace.signal, maxBuffer: 128 * 1024 });
    return new Set(stdout.split("\0").map((file) => file.replace(/^\.\/|^\.\\/, "").replaceAll("\\", "/")));
  } catch (error) {
    workspace.signal.throwIfAborted();
    const failure = error as NodeJS.ErrnoException;
    if (Number(failure.code) === 1) return new Set();
    // The Node fallback uses the same Git paths and redaction rules.
    return undefined;
  }
}

export async function searchWorkspace(
  workspace: AgentWorkspace,
  query: string,
  prefix: string,
  run = exec,
) {
  // Single-line literal queries keep line numbers precise and prevent ripgrep
  // from interpreting newline-separated input as multiple search patterns.
  if (!query || /[\0\r\n]/.test(query)) throw new Error("Search requires a single-line literal query.");
  const files = await workspace.files(prefix);
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const needle = query.toLowerCase();
  const maxFiles = 20_000;
  const maxBytes = 64 * 1024 * 1024;
  let checkedBytes = 0;
  let ripgrepAvailable = true;
  const end = Math.min(files.length, maxFiles);
  let offset = 0;
  while (offset < end) {
    workspace.signal.throwIfAborted();
    const batch: string[] = [];
    let argumentBytes = 0;
    while (offset < end && batch.length < 64 && argumentBytes < 8000) {
      const file = files[offset++]!;
      argumentBytes += Buffer.byteLength(file) + 4;
      batch.push(file);
    }
    const candidates = await Promise.all(batch.map(async (file) => {
      const metadata = await workspace.sourceMetadata(file).catch(() => null);
      return metadata ? file : null;
    }));
    const paths = candidates.filter((file): file is string => file !== null);
    if (!paths.length) continue;
    const found = ripgrepAvailable ? await matchingPaths(workspace, paths, query, run) : undefined;
    if (!found) ripgrepAvailable = false;
    for (const file of paths) {
      workspace.signal.throwIfAborted();
      if (found && !found.has(file)) continue;
      const source = await workspace.readText(file).catch(() => null);
      if (!source) continue;
      checkedBytes += source.size;
      // Apply redaction to the complete source before returning any line.
      // Preserve line positions across a multi-line redaction.
      const redacted = redactSource(source.text);
      for (const [i, line] of redacted.split("\n").entries()) {
        if (!line.toLowerCase().includes(needle)) continue;
        matches.push({ path: file, line: i + 1, text: line.slice(0, 400) });
        if (matches.length === resultLimit) return { matches, limited: true };
      }
      if (checkedBytes >= maxBytes) return { matches, limited: true };
    }
  }
  workspace.signal.throwIfAborted();
  return { matches, limited: files.length > maxFiles };
}

export function redactSource(source: string): string {
  const { masked, placeholders } = maskSecrets(source);
  return masked.replace(/«SECRET_\d+»/g, (marker: string) => {
    const original = placeholders.get(marker);
    return original ? marker + "\n".repeat(original.split("\n").length - 1) : marker;
  });
}
