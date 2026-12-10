import fs from "node:fs/promises";
import path from "node:path";

function globToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 3;
      } else {
        regex += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchGlob(filePath: string, pattern: string): boolean {
  const cleanPath = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return globToRegex(pattern).test(cleanPath);
}

export function isPathAllowed(
  workDir: string,
  relPath: string,
  allowlist: string[],
  denylist: string[]
): { allowed: boolean; reason?: string } {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleanRel || path.isAbsolute(relPath) || cleanRel.startsWith("..") || cleanRel.includes("/../")) {
    return { allowed: false, reason: "Path traversal or absolute path is forbidden" };
  }
  const resolvedRoot = path.resolve(workDir);
  const resolvedTarget = path.resolve(workDir, cleanRel);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return { allowed: false, reason: "Target escapes workspace root" };
  }

  for (const deny of denylist) {
    if (matchGlob(cleanRel, deny)) {
      return { allowed: false, reason: `Matches denylist pattern '${deny}'` };
    }
  }

  if (allowlist.length > 0 && !allowlist.some((allow) => matchGlob(cleanRel, allow))) {
    return { allowed: false, reason: "Does not match any writePathAllowlist pattern" };
  }

  return { allowed: true };
}

export interface ProposedEdit {
  path: string;
  content?: string;
  delete?: boolean;
}

export interface ApplyEditsResult {
  applied: string[];
  blocked: Array<{ path: string; reason: string }>;
}

export async function applyStructuredEdits(
  workDir: string,
  edits: ProposedEdit[],
  policy: { writePathAllowlist: string[]; writePathDenylist: string[] }
): Promise<ApplyEditsResult> {
  const applied: string[] = [];
  const blocked: Array<{ path: string; reason: string }> = [];

  for (const edit of edits) {
    const check = isPathAllowed(
      workDir,
      edit.path,
      policy.writePathAllowlist,
      policy.writePathDenylist
    );
    if (!check.allowed) {
      blocked.push({ path: edit.path, reason: check.reason ?? "Denied by policy" });
      continue;
    }

    const abs = path.resolve(workDir, edit.path);
    if (edit.delete) {
      await fs.rm(abs, { force: true });
    } else {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, edit.content ?? "", "utf8");
    }
    applied.push(edit.path);
  }

  return { applied, blocked };
}
