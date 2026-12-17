import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isPathAllowed } from "../guardrails.js";
import { isExcludedSecretFile, maskSecrets } from "../masking.js";

const exec = promisify(execFile);
const fileLimit = 256 * 1024;
const privatePaths = new Set([".git", ".instantdev", ".aigov", "node_modules", ".npmrc", ".netrc", ".ssh", ".aws", ".git-credentials"]);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function validPath(relative: string): boolean {
  return !/[\\:\x00-\x1f\x7f]/.test(relative) &&
    relative.split("/").every((part) =>
      part !== "" && !/[. ]$/.test(part) &&
      !privatePaths.has(part.toLowerCase()) && !isExcludedSecretFile(part.toLowerCase()));
}

export class AgentWorkspace {
  constructor(readonly root: string, readonly signal: AbortSignal) {}

  async files(prefix = ""): Promise<string[]> {
    if (prefix && !validPath(prefix)) throw new Error("Invalid workspace path.");
    const { stdout } = await exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: this.root,
      signal: this.signal,
      maxBuffer: 2 * 1024 * 1024,
    });
    return [...new Set(stdout.split("\0"))].filter((file) =>
      validPath(file) && (!prefix || file === prefix || file.startsWith(prefix + "/"))).sort();
  }

  private async target(relative: string, allowMissing: boolean) {
    if (!validPath(relative)) throw new Error("Invalid workspace path.");
    let current = this.root;
    const parts = relative.split("/");
    for (const [index, part] of parts.entries()) {
      this.signal.throwIfAborted();
      current = path.join(current, part);
      const last = index === parts.length - 1;
      const stat = await fs.lstat(current).catch((err: NodeJS.ErrnoException) => {
        if (last && allowMissing && err.code === "ENOENT") return null;
        throw err;
      });
      if (stat && !(last ? stat.isFile() : stat.isDirectory())) {
        throw new Error("Workspace path must contain regular directories and a regular file.");
      }
    }
    return current;
  }

  private async readText(relative: string) {
    const file = await this.target(relative, false);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size > fileLimit) throw new Error("File exceeds the regular text file limit.");
      const bytes = Buffer.alloc(st.size + 1);
      let length = 0;
      while (length < bytes.length) {
        this.signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== st.size) throw new Error("File changed during the read.");
      const buffer = bytes.subarray(0, length);
      if (buffer.includes(0)) throw new Error("File is binary.");
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
      return { text, sha256: digest(text), mode: st.mode & 0o777, size: st.size };
    } finally {
      await handle.close();
    }
  }

  private async isIgnored(relative: string): Promise<boolean> {
    try {
      await exec("git", ["check-ignore", "-q", "--", relative], { cwd: this.root, signal: this.signal });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code !== 1) throw err;
      return false;
    }
  }

  async read(relative: string, start: number, lines: number) {
    if (!validPath(relative) || await this.isIgnored(relative)) throw new Error("Path is outside the readable workspace.");

    const file = await this.readText(relative);
    const content = maskSecrets(file.text).masked.split("\n");
    const snippet = content.slice(start - 1, start - 1 + lines).join("\n");
    return {
      path: relative, sha256: file.sha256, start, totalLines: content.length,
      text: snippet.slice(0, 8_000), truncated: snippet.length > 8_000,
    };
  }

  async search(query: string, prefix: string) {
    const files = await this.files(prefix);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let bytes = 0;
    const queryLower = query.toLowerCase();
    for (const relative of files.slice(0, 2000)) {
      this.signal.throwIfAborted();
      const file = await this.readText(relative).catch(() => null);
      if (!file) continue;
      bytes += file.size;
      const lines = maskSecrets(file.text).masked.split("\n");
      for (const [i, line] of lines.entries()) {
        if (line.toLowerCase().includes(queryLower)) {
          matches.push({ path: relative, line: i + 1, text: line.slice(0, 400) });
          if (matches.length === 20) return { matches, limited: true };
        }
      }
      if (bytes >= 8 * 1024 * 1024) return { matches, limited: true };
    }
    return { matches, limited: files.length > 2000 };
  }

  async patch(
    patch: { path: string; sha256: string; before: string; after: string },
    policy: { writePathAllowlist: string[]; writePathDenylist: string[] },
    approve: (relative: string) => Promise<boolean>,
  ) {
    const relative = patch.path;
    const check = isPathAllowed(this.root, relative, policy.writePathAllowlist, policy.writePathDenylist);
    if (!check.allowed) return { error: check.reason ?? "Path denied by policy." };
    if (/«SECRET_\d+»/.test(patch.before + patch.after) || maskSecrets(patch.after).count > 0) {
      return { error: "Patch contains potentially sensitive text or redaction markers." };
    }

    if (!validPath(relative) || await this.isIgnored(relative)) return { error: "Path is outside the writable workspace." };
    const creating = patch.sha256 === "new";
    const target = await this.target(relative, creating);
    const original = creating ? null : await this.readText(relative);
    if (creating) {
      const existing = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (existing || patch.before !== "") return { error: "Creation requires a missing file and an empty before value." };
    }
    const before = patch.before;
    const start = original?.text.indexOf(before) ?? 0;
    if (original && (
      original.sha256 !== patch.sha256 || !before || start < 0 ||
      original.text.indexOf(before, start + 1) !== -1
    )) {
      return { error: "Patch needs the current file hash and a unique exact match. Read the file again." };
    }
    const content = original
      ? original.text.slice(0, start) + patch.after + original.text.slice(start + before.length)
      : patch.after;
    if (content === original?.text) return { error: "Patch would make no changes." };
    if (Buffer.byteLength(content) > fileLimit) return { error: "Patched file would exceed the size limit." };
    if (!(await approve(relative))) return { error: "Patch approval was rejected or expired." };
    this.signal.throwIfAborted();
    await this.target(relative, creating);

    const temp = path.join(path.dirname(target), `.instantdev-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temp, content, { flag: "wx", mode: original?.mode ?? 0o644 });
      if (original) {
        await fs.chmod(temp, original.mode);
        if ((await this.readText(relative)).sha256 !== original.sha256) {
          return { error: "File changed while the patch was being approved." };
        }
      }
      this.signal.throwIfAborted();
      if (creating) await fs.link(temp, target);
      else await fs.rename(temp, target);
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return { path: relative, sha256: digest(content) };
  }
}
