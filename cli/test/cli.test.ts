import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityAdapter,
  buildContinuationPack,
  ClaudeAdapter,
  collectWorkspaceContext,
  computeCacheKey,
  enqueueOutbox,
  getLocalCache,
  isExcludedSecretFile,
  loadProviderSecrets,
  LocalLlmAdapter,
  maskSecrets,
  parseReplLine,
  readOutbox,
  removeSecrets,
  RollingHistoryManager,
  saveProviderSecrets,
  selectProviderAdapter,
  setLocalCache,
  shouldCheckpoint,
  shouldRollover,
  StubProviderAdapter,
  unmaskSecrets,
} from "../src/index.js";

describe("@instantdev/cli", () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    for (const d of tmpDirs) {
      await fs.rm(d, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
  });

  it("masks and unmasks secrets locally without leaking raw values", () => {
    const secret = "ghp_1234567890abcdef1234567890abcdef1234";
    const { masked, count, placeholders } = maskSecrets(`Use token ${secret} to call GitHub`);
    expect(count).toBe(1);
    expect(masked).not.toContain(secret);
    expect(masked).toContain("«SECRET_1»");
    expect(unmaskSecrets(`Configured ${masked}`, placeholders)).toContain(secret);
    const removed = removeSecrets(`Use token ${secret} to call GitHub`);
    expect(removed.count).toBe(1);
    expect(removed.cleaned).not.toContain(secret);
    expect(removed.cleaned).toContain("[REMOVED]");

    const kv = maskSecrets("my password is hello123");
    expect(kv.count).toBe(1);
    expect(kv.masked).toBe("my password is «SECRET_1»");
    expect(removeSecrets("my password is hello123").cleaned).toBe("my password is [REMOVED]");

    expect(isExcludedSecretFile(".env.production")).toBe(true);
    expect(isExcludedSecretFile("src/index.ts")).toBe(false);
  });

  it("computes deterministic cache keys and stores local cache & offline outbox", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-cli-"));
    tmpDirs.push(tmp);
    process.env.INSTANTDEV_HOME = tmp;

    const key = computeCacheKey({
      normalisedPrompt: "explain otp",
      contextManifestHash: "h1",
      repoTreeHash: "t1",
      modelId: "claude-sonnet-4-20250514",
      policyVersion: 1,
    });
    await setLocalCache({
      cacheKey: key,
      result: "OTP resend limit is 3/min",
      tokens: 42,
      createdAt: new Date().toISOString(),
    });
    const hit = await getLocalCache(key);
    expect(hit?.tokens).toBe(42);

    await enqueueOutbox({
      taskId: "t1",
      type: "file.read",
      actor: { kind: "agent", id: "claude" },
      payload: { path: "src/app.ts" },
      idempotencyKey: "idem-1",
      at: new Date().toISOString(),
    });
    const queued = await readOutbox();
    expect(queued).toHaveLength(1);
  });

  it("handles context rollover thresholds, Continuation Pack, and model limit detection", async () => {
    expect(shouldCheckpoint(70_000, 100_000)).toBe(true);
    expect(shouldRollover(85_000, 100_000)).toBe(true);

    const pack = buildContinuationPack({
      taskId: "t1",
      attempt: 2,
      model: "claude-sonnet-4-20250514",
      decisions: ["Use Redis sliding window"],
      verifiedWork: ["Auth middleware passes"],
      openItems: ["Add OTP resend limit"],
      fileHashes: { "src/otp.ts": "abc123" },
      summary: "Continuing OTP task",
    });
    expect(pack.attempt).toBe(2);

    const limited = new StubProviderAdapter({ simulateLimit: true });
    await expect(
      limited.invoke({ model: "claude-sonnet-4-20250514", promptMasked: "hi" })
    ).rejects.toThrow(/Model limit reached/);
  });

  it("parses interactive REPL prompts, slash commands, and exit", () => {
    expect(parseReplLine("")).toEqual({ kind: "empty" });
    expect(parseReplLine("/exit")).toEqual({ kind: "exit" });
    expect(parseReplLine("quit")).toEqual({ kind: "exit" });
    expect(parseReplLine("/model local-llama3")).toEqual({
      kind: "slash",
      cmd: "model",
      args: ["local-llama3"],
    });
    expect(parseReplLine("add OTP resend limit")).toEqual({
      kind: "prompt",
      text: "add OTP resend limit",
    });
  });

  it("encrypts provider credentials locally and routes adapters by model", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-prov-"));
    tmpDirs.push(tmp);
    process.env.INSTANTDEV_HOME = tmp;

    await saveProviderSecrets({
      anthropicApiKey: "sk-ant-test",
      antigravityApiKey: "agy-key",
      localLlmUrl: "http://127.0.0.1:11434/v1",
    });
    const loaded = await loadProviderSecrets();
    expect(loaded.anthropicApiKey).toBe("sk-ant-test");
    expect(loaded.antigravityApiKey).toBe("agy-key");
    expect(loaded.localLlmUrl).toBe("http://127.0.0.1:11434/v1");

    const prevStub = process.env.INSTANTDEV_STUB_PROVIDER;
    delete process.env.INSTANTDEV_STUB_PROVIDER;
    expect(selectProviderAdapter("claude-sonnet-4-20250514")).toBeInstanceOf(ClaudeAdapter);
    expect(selectProviderAdapter("antigravity-coding-1")).toBeInstanceOf(AntigravityAdapter);
    expect(selectProviderAdapter("local-llama3")).toBeInstanceOf(LocalLlmAdapter);
    if (prevStub !== undefined) process.env.INSTANTDEV_STUB_PROVIDER = prevStub;
  });

  it("prunes rolling history, carries context across model switches, and triggers rollover", () => {
    const mgr = new RollingHistoryManager(2);
    mgr.recordTurn(
      "My name is Divyansh Singh.",
      "Nice to meet you, Divyansh Singh! " + "detail ".repeat(50),
      150
    );
    mgr.recordTurn("Turn 2 " + "x".repeat(400), "Reply 2 " + "y".repeat(400), 220);
    mgr.recordTurn("Turn 3 " + "a".repeat(400), "Reply 3 " + "b".repeat(400), 220);

    const ctx = mgr.getContextForPrompt();
    expect(ctx.recentTurns).toHaveLength(2);
    expect(ctx.systemContext).toContain("Divyansh Singh");
    expect(ctx.pruningSavedTokens).toBeGreaterThan(0);

    // Checkpoint at 70% and rollover at 85%
    expect(mgr.checkAndRollover("t1", "gemini-2.5-flash", 700).event).toBe("checkpoint");
    const roll = mgr.checkAndRollover("t1", "gemini-2.5-flash", 600);
    expect(roll.event).toBe("rollover");
    expect(roll.pack?.attempt).toBe(2);

    // Model switch preserves context in ContinuationPack
    const sw = mgr.rolloverForModelSwitch("t1", "claude-sonnet-4-20250514");
    expect(sw.pack.summary).toContain("Divyansh Singh");
    expect(mgr.getContextForPrompt().systemContext).toContain("Continuation Pack #3");
  });

  it("discovers relevant local workspace files, masks secrets, and excludes .env", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-ws-"));
    tmpDirs.push(tmp);
    await fs.mkdir(path.join(tmp, "src/auth"), { recursive: true });
    await fs.mkdir(path.join(tmp, "node_modules/pkg"), { recursive: true });
    await fs.writeFile(path.join(tmp, ".env"), "SECRET=supersecret\n");
    await fs.writeFile(path.join(tmp, "node_modules/pkg/index.js"), "console.log(1);");
    await fs.writeFile(
      path.join(tmp, "src/auth/login.ts"),
      "export function login() { const k = 'ghp_1234567890abcdef1234567890abcdef1234'; return k; }"
    );
    await fs.writeFile(path.join(tmp, "src/other.ts"), "export const x = 1;");

    const ctx = await collectWorkspaceContext(tmp, "explain the login auth flow");
    expect(ctx.selectedFiles[0]).toBe("src/auth/login.ts");
    expect(ctx.workspaceContext).not.toContain(".env");
    expect(ctx.workspaceContext).not.toContain("node_modules");
    expect(ctx.workspaceContext).not.toContain("ghp_1234567890");
    expect(ctx.workspaceContext).toContain("«SECRET_1»");
  });
});
