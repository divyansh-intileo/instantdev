import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { searchWorkspace } from "../src/core/agent/search.js";
import { findWorkspaceSymbols } from "../src/core/agent/symbol-index.js";
import { extractSymbols } from "../src/core/agent/symbols.js";
import { AgentWorkspace } from "../src/core/agent/workspace.js";

const folders: string[] = [];
async function fixture() {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-codebase-"));
  folders.push(parent);
  vi.stubEnv("INSTANTDEV_HOME", path.join(parent, "home"));
  const root = path.join(parent, "repo");
  execFileSync("git", ["init", "-q", root]);
  await fs.writeFile(path.join(root, ".gitignore"), "ignored.ts\n");
  const workspace = new AgentWorkspace(root, new AbortController().signal);
  return { root, parent, workspace, write: (file: string, source: string) => fs.writeFile(path.join(root, file), source) };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(folders.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("codebase search", () => {
  it("uses literal ripgrep over the permitted Git inventory and masks matching lines", async () => {
    const { workspace, root, parent, write } = await fixture();
    await write("-special.ts", "let password = 'test-secret';\nexport const item = '[x]';\n");
    await write("ignored.ts", "const hidden = '[x]';");
    await write(".env", "API_KEY=[x]");
    await fs.writeFile(path.join(parent, "outside.ts"), "const outside = '[x]';");
    await fs.symlink(path.join(parent, "outside.ts"), path.join(root, "link.ts"));
    const run = vi.fn().mockResolvedValue({ stdout: "./-special.ts\0", stderr: "" });
    const result = await searchWorkspace(workspace, "[x]", "", run);
    expect(run).toHaveBeenCalledWith("rg", expect.arrayContaining([
      "--no-config", "--fixed-strings", "--ignore-case", "-e", "[x]", "--", "./-special.ts",
    ]), expect.objectContaining({ cwd: root, signal: workspace.signal }));
    const arguments_ = run.mock.calls[0]?.[1];
    expect(arguments_).not.toContain("./ignored.ts");
    expect(arguments_).not.toContain("./.env");
    expect(arguments_).not.toContain("./link.ts");
    expect(result).toEqual({ matches: [{ path: "-special.ts", line: 2, text: "export const item = '[x]';" }], limited: false });
    expect((await searchWorkspace(workspace, "password", "-special.ts", run)).matches[0]?.text).not.toContain("test-secret");
  });

  it("keeps line numbers after multi-line redaction and falls back when rg is missing", async () => {
    const { workspace, write } = await fixture();
    await write("code.ts", "// -----BEGIN PRIVATE KEY-----\nsecret line\n-----END PRIVATE KEY-----\nexport const result = 3;\n");
    const missing = vi.fn().mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await searchWorkspace(workspace, "RESULT", "", missing)).toEqual({
      matches: [{ path: "code.ts", line: 4, text: "export const result = 3;" }], limited: false,
    });
    expect(await searchWorkspace(workspace, "secret line", "", missing)).toMatchObject({ matches: [] });
    expect(await workspace.read("code.ts", 4, 1)).toMatchObject({ text: "export const result = 3;" });
  });

  it("treats the ripgrep no-match status as a result and honors cancellation", async () => {
    const { root, workspace, write } = await fixture();
    await write("code.ts", "const match = true;");
    const noMatches = vi.fn().mockRejectedValue({ code: 1 });
    expect(await searchWorkspace(workspace, "match", "", noMatches)).toMatchObject({ matches: [] });
    const abort = new AbortController();
    abort.abort(new Error("Cancelled"));
    await expect(searchWorkspace(new AgentWorkspace(root, abort.signal), "match", "", noMatches)).rejects.toThrow();
  });
});

describe("Tree-sitter symbol index", () => {
  it("extracts declarations and source locations without matching comments", async () => {
    const signal = new AbortController().signal;
    const samples = [
      ["typescript", "// function ghost() {}\ninterface Item {}\nconst make = () => 1;", [["Item", "interface", 2], ["make", "function", 3]]],
      ["tsx", "export function Card() { return <div />; }", [["Card", "function", 1]]],
      ["javascript", "class Widget { render() {} }", [["Widget", "class", 1], ["render", "method", 1]]],
      ["python", "class Item:\n    def make(self):\n        pass", [["Item", "class", 1], ["make", "method", 2]]],
      ["go", "package main\nfunc Make() {}", [["Make", "function", 2]]],
      ["rust", "struct Item;\nfn make() {}", [["Item", "type", 1], ["make", "function", 2]]],
    ] as const;
    for (const [language, source, outcome] of samples) {
      const result = await extractSymbols(language, source, signal);
      expect(result?.symbols.map(({ name, kind, line }) => [name, kind, line])).toEqual(outcome);
    }
  });

  it("refreshes changed and added files, removes deleted entries, and persists unchanged symbols", async () => {
    const { workspace, root, write } = await fixture();
    await write("a.ts", "export function alpha() {}");
    await write("b.ts", "export const alpine = () => 1;");
    await write("ignored.ts", "export function alpha() {}");
    const extract = vi.fn(extractSymbols);
    const lookup = (name: string, prefix?: string) => findWorkspaceSymbols(
      new AgentWorkspace(root, workspace.signal), { name, ...(prefix ? { prefix } : {}) }, extract,
    );
    expect((await lookup("al")).matches.map((s) => s.name)).toEqual(["alpha", "alpine"]);
    expect(extract).toHaveBeenCalledTimes(2);
    expect((await lookup("alpha", "a.ts")).matches[0]?.name).toBe("alpha");
    expect(extract).toHaveBeenCalledTimes(2);
    await write("a.ts", "export function alter() {}");
    await fs.rename(path.join(root, "b.ts"), path.join(root, "c.ts"));
    expect((await lookup("al")).matches.map((s) => [s.path, s.name])).toEqual([["a.ts", "alter"], ["c.ts", "alpine"]]);
    expect(extract).toHaveBeenCalledTimes(4);
    expect((await lookup("alpha")).matches).toEqual([]);
    expect(extract).toHaveBeenCalledTimes(4);
    const cache = path.join(process.env.INSTANTDEV_HOME!, "symbol-index");
    const entries = JSON.parse(await fs.readFile(path.join(cache, (await fs.readdir(cache))[0]!), "utf8")).entries;
    expect(entries.map((entry: { path: string }) => entry.path)).toEqual(["a.ts", "c.ts"]);
    expect(JSON.stringify(entries)).not.toContain("export function");
  });

  it("reuses identical content across worktrees and checks edits within the new worktree", async () => {
    const { workspace, root, parent, write } = await fixture();
    await write("mod.ts", "export function first() {}");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Add symbols");
    const taskRoot = path.join(parent, "task");
    git("worktree", "add", "--detach", taskRoot);
    const other = new AgentWorkspace(taskRoot, workspace.signal);
    const extract = vi.fn(extractSymbols);
    await findWorkspaceSymbols(workspace, { name: "first" }, extract);
    expect((await findWorkspaceSymbols(other, { name: "first" }, extract)).matches[0]?.path).toBe("mod.ts");
    expect(extract).toHaveBeenCalledTimes(1);
    const { sha256 } = await other.read("mod.ts", 1, 1);
    await other.patch({ path: "mod.ts", sha256, before: "first", after: "later" }, {
      writePathAllowlist: [], writePathDenylist: [],
    }, async () => true);
    expect((await findWorkspaceSymbols(other, { name: "later", kind: "function" }, extract)).matches[0]?.name).toBe("later");
    expect(extract).toHaveBeenCalledTimes(2);
    expect((await findWorkspaceSymbols(workspace, { name: "later" }, extract)).matches).toEqual([]);
  });
});
