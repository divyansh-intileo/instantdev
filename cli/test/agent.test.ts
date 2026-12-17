import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContract } from "@instantdev/shared";
import { anthropicToolTurn } from "../src/core/agent/anthropic.js";
import { runAgentLoop, type ToolCall, type ToolModel } from "../src/core/agent/loop.js";
import { runToolTask } from "../src/core/agent/task.js";
import { verifyInContainer } from "../src/core/agent/verification.js";
import { runPromptTask } from "../src/core/runner.js";
import { AgentWorkspace } from "../src/core/agent/workspace.js";

const tmpDirs: string[] = [];
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-agent-"));
  tmpDirs.push(root);
  vi.stubEnv("INSTANTDEV_HOME", path.join(root, ".instantdev"));
  execFileSync("git", ["init", "-q", root]);
  await fs.writeFile(path.join(root, "counter.ts"), "export const count = 1;\n");
  await fs.writeFile(path.join(root, ".gitignore"), "ignored.txt\n");
  await fs.writeFile(path.join(root, "ignored.txt"), "private");
  return root;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const usage = () => ({ in: 0, out: 0, cached: 0 });
const result = (calls: ToolCall[] = [], text = "") => ({
  text, calls, complete: calls.length === 0, usage: { in: 10, out: 2, cached: 0 },
});
const contract: ExecutionContract = {
  taskId: "task", promptId: "prompt", seq: 1,
  allowedModels: ["claude"], selectedModel: "claude",
  allowedTools: ["read", "edit", "test"], writePathAllowlist: ["counter.ts"],
  writePathDenylist: [], requireApprovalFor: [], policyVersion: 1, tokenBudget: 1000, cacheHit: null,
};

describe("coding agent", () => {
  it("explores and patches over multiple turns, then reports an unchecked edit", async () => {
    const root = await fixture();
    const total = usage();
    const event = vi.fn(async () => {});
    const turn = vi.fn<ToolModel["turn"]>()
      .mockResolvedValueOnce(result([
        { id: "search", name: "search_code", input: { query: "const count" } },
        { id: "symbol", name: "find_symbols", input: { name: "count", kind: "variable" } },
      ]))
      .mockImplementationOnce(async ({ messages, tools }) => {
        expect(messages.at(-1)).toMatchObject({ role: "tool", results: [
          { id: "search", content: expect.stringContaining("counter.ts") },
          { id: "symbol", content: expect.stringContaining('"name":"count"') },
        ] });
        expect(tools.some((tool) => tool.name === "run_verification")).toBe(false);
        return result([{ id: "read", name: "read_file", input: { path: "counter.ts" } }]);
      })
      .mockImplementationOnce(async ({ messages }) => {
        const msg = messages.at(-1);
        if (msg?.role !== "tool") throw new Error("Expected tool results.");
        const { sha256 } = JSON.parse(msg.results[0]!.content);
        return result([{ id: "patch", name: "apply_patch", input: { path: "counter.ts", sha256, before: "count = 1", after: "count = 2" } }]);
      })
      .mockImplementationOnce(async ({ messages }) => {
        expect(messages.at(-1)).toMatchObject({ results: [{ id: "patch", failed: false }] });
        return result([], "Updated count.");
      });
    const outcome = await runToolTask({
      adapter: { turn }, contract, root, prompt: "Set the default count to 2", history: "",
      usage: total, signal: new AbortController().signal, event,
    });
    expect(outcome).toMatchObject({ status: "blocked", changed: true });
    expect(await fs.readFile(path.join(root, "counter.ts"), "utf8")).toContain("count = 2");
    expect(total).toEqual({ in: 40, out: 8, cached: 0 });
    expect(event).toHaveBeenCalledWith("file.edited", { path: "counter.ts" });
  });

  it("refuses unapproved tools even when the provider requests them", async () => {
    const root = await fixture();
    const turn = vi.fn<ToolModel["turn"]>()
      .mockResolvedValueOnce(result([{ id: "patch", name: "apply_patch", input: {} }]))
      .mockImplementationOnce(async ({ tools, messages }) => {
        expect(tools.map((tool) => tool.name)).toEqual(["list_files", "read_file", "search_code", "find_symbols"]);
        expect(messages.at(-1)).toMatchObject({ results: [{ failed: true, content: expect.stringContaining("execution policy") }] });
        return result([], "Read-only.");
      });
    const outcome = await runToolTask({
      adapter: { turn }, contract: { ...contract, allowedTools: ["read"] }, root, prompt: "inspect",
      history: "", usage: usage(), signal: new AbortController().signal, event: async () => {},
    });
    expect(outcome.changed).toBe(false);
  });

  it("enforces file boundaries, revision checks and approval before writing", async () => {
    const root = await fixture();
    const reader = new AgentWorkspace(root, new AbortController().signal);
    const outside = path.join(root, "ignored.txt");
    await fs.symlink(outside, path.join(root, "link.ts"));
    await expect(reader.read("link.ts", 1, 1)).rejects.toThrow("regular");
    await expect(reader.read("ignored.txt", 1, 1)).rejects.toThrow("readable workspace");
    await expect(reader.read("../counter.ts", 1, 1)).rejects.toThrow("readable workspace");
    const { sha256 } = await reader.read("counter.ts", 1, 1);
    const patch = { path: "counter.ts", sha256, before: "count = 1", after: "count = 2" };
    expect(await reader.patch(patch, { ...contract, writePathDenylist: ["counter.ts"] }, async () => true)).toHaveProperty("error");
    expect(await reader.patch(patch, contract, async () => false)).toHaveProperty("error");
    expect(await reader.patch(patch, contract, async () => {
      await fs.writeFile(path.join(root, "counter.ts"), "export const count = 3;\n");
      return true;
    })).toMatchObject({ error: expect.stringContaining("changed") });
    expect(await fs.readFile(path.join(root, "counter.ts"), "utf8")).toContain("count = 3");
  });

  it("stops before dispatch when budget is exceeded or cancellation arrives", async () => {
    const controller = new AbortController();
    const execute = vi.fn();
    const turnResult = result([{ id: "read", name: "read_file", input: {} }]);
    const input = {
      model: "claude", system: "", prompt: "read", tools: [{ name: "read_file", description: "", inputSchema: {} }],
      execute, usage: usage(), tokenBudget: 10, maxTurns: 4, maxCalls: 4, signal: controller.signal,
    };
    await expect(runAgentLoop({ ...input, adapter: { turn: async () => turnResult } })).rejects.toThrow("token budget");
    await expect(runAgentLoop({
      ...input, usage: usage(), tokenBudget: 100, adapter: { turn: async () => {
        controller.abort(new Error("Cancelled"));
        return turnResult;
      } },
    })).rejects.toThrow("Cancelled");
    expect(execute).not.toHaveBeenCalled();
  });

  it("round-trips native Claude tool messages and reserves output tokens", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ input_tokens: 20 }))
      .mockResolvedValueOnce(Response.json({
        stop_reason: "tool_use", content: [{ type: "tool_use", id: "next", name: "read_file", input: { path: "b" } }],
        usage: { input_tokens: 20, output_tokens: 5 },
      }));
    vi.stubGlobal("fetch", fetch);
    const response = await anthropicToolTurn({
      model: "claude", system: "system",
      messages: [
        { role: "user", text: "read files" },
        { role: "assistant", text: "", calls: [{ id: "first", name: "read_file", input: { path: "a" } }] },
        { role: "tool", results: [{ id: "first", content: "file contents", failed: false }] },
      ],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
      remainingTokens: 30,
      signal: new AbortController().signal,
    }, () => { throw new Error("Rate limited"); });
    expect(response.calls).toEqual([{ id: "next", name: "read_file", input: { path: "b" } }]);
    const request = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
    expect(request).toMatchObject({
      max_tokens: 10,
      messages: [
        { role: "user" },
        { role: "assistant", content: [{ type: "tool_use", id: "first" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "first", content: "file contents" }] },
      ],
    });
  });

  it("runs through the task contract in an isolated worktree and bypasses reply caching", async () => {
    const root = await fixture();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-home-"));
    tmpDirs.push(home);
    vi.stubEnv("INSTANTDEV_HOME", home);
    for (const args of [
      ["config", "user.name", "Test"],
      ["config", "user.email", "test@example.com"],
      ["add", "counter.ts", ".gitignore"],
      ["commit", "-qm", "Initial"],
    ]) execFileSync("git", args, { cwd: root });
    await fs.writeFile(path.join(root, "counter.ts"), "export const count = 9;\n");
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/v1/tasks") return Response.json({ id: "task" });
      if (pathname.endsWith("/lease/heartbeat")) return Response.json({ fence: 1, status: "running" });
      if (pathname.endsWith("/prompts")) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ noCache: true, contextManifest: [] });
        return Response.json(contract);
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetch);
    const turn = vi.fn<ToolModel["turn"]>()
      .mockResolvedValueOnce(result([{ id: "read", name: "read_file", input: { path: "counter.ts" } }]))
      .mockImplementationOnce(async ({ messages }) => {
        const msg = messages.at(-1);
        if (msg?.role !== "tool") throw new Error("Expected tool results.");
        const { sha256, text } = JSON.parse(msg.results[0]!.content);
        expect(text).toContain("count = 1");
        return result([{ id: "patch", name: "apply_patch", input: { path: "counter.ts", sha256, before: "count = 1", after: "count = 2" } }]);
      })
      .mockResolvedValueOnce(result([], "Updated count."));
    const outcome = await runPromptTask({
      cwd: root, projectId: "project", promptText: "Change the default count",
      agent: { signal: new AbortController().signal },
      adapter: {
        name: "test", turn, estimateTokens: () => 1, detectLimit: () => false,
        invoke: vi.fn().mockRejectedValue(new Error("Unexpected legacy provider call")),
      },
    });
    expect(outcome).toMatchObject({ exitCode: 8, taskId: "task", responseText: "Updated count." });
    expect(await fs.readFile(path.join(outcome.worktreeDir!, "counter.ts"), "utf8")).toContain("count = 2");
    expect(await fs.readFile(path.join(root, "counter.ts"), "utf8")).toContain("count = 9");
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/changes"))).toBe(true);
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/cache"))).toBe(false);
  });

  it("runs a fixed check in a restricted container and masks output", async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockRejectedValueOnce({ code: 1, stderr: "failed with ghp_1234567890abcdef1234567890abcdef1234" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });
    const response = await verifyInContainer("/tmp/project", "check:local", "test", new AbortController().signal, run);
    expect(run.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([
      "create", "--network=none", "--read-only", "type=bind,source=/tmp/project,target=/workspace,readonly",
    ]));
    expect(run.mock.calls[0]?.[1].slice(-3)).toEqual(["check:local", "npm", "test"]);
    expect(run.mock.calls[2]?.[1].slice(0, 2)).toEqual(["rm", "--force"]);
    expect(response).toEqual({ passed: false, exitCode: 1, output: "failed with «SECRET_1»" });
  });
});
