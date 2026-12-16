import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityAdapter,
  applyStructuredEdits,
  buildContinuationPack,
  ClaudeAdapter,
  classifyRisk,
  collectWorkspaceContext,
  commitWithPromptTrailer,
  computeCacheKey,
  createTaskWorktree,
  detectVerificationCommand,
  diffPatchByFile,
  diffStatsSince,
  enqueueOutbox,
  getLocalCache,
  isExcludedSecretFile,
  isPathAllowed,
  isWorkingTreeDirty,
  loadProviderSecrets,
  LocalLlmAdapter,
  maskSecrets,
  parseAgentActions,
  parseReplLine,
  parseTaskPlan,
  readOutbox,
  removeSecrets,
  removeTaskWorktree,
  rollbackPromptCommit,
  RollingHistoryManager,
  runVerification,
  saveProviderSecrets,
  selectProviderAdapter,
  setLocalCache,
  shouldCheckpoint,
  shouldRollover,
  StubProviderAdapter,
  unmaskSecrets,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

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

  it("creates isolated task worktree, commits with InstantDev-Prompt trailer, and rolls back", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-git-"));
    const wtDir = path.join(os.tmpdir(), `instantdev-wt-${Date.now()}`);
    tmpDirs.push(repo, wtDir);

    await execFileAsync("git", ["init"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "dev@example.com"], { cwd: repo });
    await execFileAsync("git", ["config", "user.name", "Dev"], { cwd: repo });
    await fs.writeFile(path.join(repo, "app.ts"), "export const v = 1;\n");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    // Dirty check
    expect(await isWorkingTreeDirty(repo)).toBe(false);
    await fs.writeFile(path.join(repo, "scratch.txt"), "uncommitted\n");
    expect(await isWorkingTreeDirty(repo)).toBe(true);

    // Worktree isolates from HEAD without touching main repo
    const wt = await createTaskWorktree(repo, "task12345678", "add-otp-limit", wtDir);
    expect(wt.branch).toBe("instantdev/12345678-add-otp-limit");
    expect(await isWorkingTreeDirty(wt.worktreeDir)).toBe(false);

    // Edit in worktree, diffStatsSince, diffPatchByFile, commit with trailer
    await fs.writeFile(
      path.join(wt.worktreeDir, "app.ts"),
      "export const v = 2;\n// token: ghp_1234567890abcdef1234567890abcdef1234\n"
    );
    const stats = await diffStatsSince(wt.worktreeDir);
    expect(stats).toEqual([{ path: "app.ts", status: "modified", add: 2, del: 1 }]);
    const patches = await diffPatchByFile(wt.worktreeDir);
    expect(patches.get("app.ts")).toContain("+export const v = 2;");
    expect(patches.get("app.ts")).not.toContain("ghp_1234567890");
    expect(patches.get("app.ts")).toContain("«SECRET_1»");

    const sha = await commitWithPromptTrailer(wt.worktreeDir, "Update v to 2", "prompt_99");
    expect(sha).toBeTruthy();
    const { stdout: logOut } = await execFileAsync("git", ["log", "-n", "1", "--pretty=%B"], {
      cwd: wt.worktreeDir,
    });
    expect(logOut).toContain("InstantDev-Prompt: prompt_99");

    // Rollback prompt commit
    const rb = await rollbackPromptCommit(wt.worktreeDir, "prompt_99");
    expect(rb.ok).toBe(true);
    const contentAfter = await fs.readFile(path.join(wt.worktreeDir, "app.ts"), "utf8");
    expect(contentAfter).toBe("export const v = 1;\n");

    await removeTaskWorktree(repo, wt.worktreeDir);
  });

  it("parses structured agent edits and enforces path allowlist/denylist guardrails", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-guard-"));
    tmpDirs.push(tmp);

    const rawResponse = [
      "Added OTP rate limiter.",
      "```instantdev-actions",
      JSON.stringify({
        edits: [
          { path: "src/otp.ts", content: "export const limit = 3;\n" },
          { path: ".env", content: "SECRET=hack\n" },
          { path: "../escape.ts", content: "bad\n" },
          { path: "certs/key.pem", content: "bad\n" },
        ],
        commands: ["pnpm test"],
      }),
      "```",
    ].join("\n");

    const parsed = parseAgentActions(rawResponse);
    expect(parsed.cleanText).toBe("Added OTP rate limiter.");
    expect(parsed.edits).toHaveLength(4);
    expect(parsed.commands).toEqual(["pnpm test"]);

    expect(isPathAllowed(tmp, "../escape.ts", ["**/*"], []).allowed).toBe(false);
    expect(isPathAllowed(tmp, ".env.local", ["**/*"], [".env*"]).allowed).toBe(false);
    expect(isPathAllowed(tmp, "src/otp.ts", ["src/**"], [".env*"]).allowed).toBe(true);

    const applied = await applyStructuredEdits(tmp, parsed.edits, {
      writePathAllowlist: ["src/**"],
      writePathDenylist: [".env*", "**/*.pem", ".git/**"],
    });
    expect(applied.applied).toEqual(["src/otp.ts"]);
    expect(applied.blocked.map((b) => b.path)).toEqual([".env", "../escape.ts", "certs/key.pem"]);
    expect(await fs.readFile(path.join(tmp, "src/otp.ts"), "utf8")).toBe("export const limit = 3;\n");
  });

  it("classifies risky edits and commands requiring human approval", () => {
    const policy = [
      "migration",
      "dependency_add",
      "git_push",
      "deploy",
      "policy_change",
      "destructive_cmd",
    ] as const;

    expect(
      classifyRisk(
        [{ path: "src/otp.ts", content: "export const x = 1;" }],
        ["pnpm test"],
        [...policy]
      )
    ).toEqual([]);

    const findings = classifyRisk(
      [
        { path: "package.json", content: "{}" },
        { path: "db/migrations/001_init.sql", content: "CREATE TABLE t;" },
      ],
      ["pnpm add zod", "git push origin main", "rm -rf /tmp/foo"],
      [...policy]
    );
    expect(findings.map((f) => f.risk)).toEqual([
      "dependency_add",
      "migration",
      "dependency_add",
      "git_push",
      "destructive_cmd",
    ]);
  });

  it("detects verification command and runs tests while masking secrets in output", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "instantdev-verify-"));
    tmpDirs.push(tmp);

    await fs.writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ name: "sample", scripts: { test: "echo \"Error: no test specified\" && exit 1" } })
    );
    expect(await detectVerificationCommand(tmp)).toBeNull();
    expect(await detectVerificationCommand(tmp, ["pnpm test"])).toBe("pnpm test");

    await fs.writeFile(
      path.join(tmp, "package.json"),
      JSON.stringify({ name: "sample", scripts: { test: "node -e 'console.log(\"ok\")'" } })
    );
    expect(await detectVerificationCommand(tmp)).toBe("npm test");

    const passRes = await runVerification(tmp, "node -e \"console.log('tests passed')\"");
    expect(passRes.passed).toBe(true);
    expect(passRes.exitCode).toBe(0);

    const failRes = await runVerification(
      tmp,
      "node -e \"console.error('failed with ghp_1234567890abcdef1234567890abcdef1234'); process.exit(1)\""
    );
    expect(failRes.passed).toBe(false);
    expect(failRes.exitCode).toBe(1);
    expect(failRes.outputMasked).not.toContain("ghp_1234567890");
    expect(failRes.outputMasked).toContain("«SECRET_1»");
  });

  it("parses structured TaskSpecification and WorkPackages from planner output", () => {
    const raw = [
      "```json",
      JSON.stringify({
        summary: "Implement OTP rate limiting",
        goals: ["Prevent brute-force OTP resend"],
        acceptanceCriteria: ["429 returned after 3 resends"],
        openQuestions: [],
        workPackages: [
          {
            id: "WP-1",
            title: "Redis sliding window",
            description: "Add limiter middleware",
            ownerRole: "backend",
            dependsOn: [],
            writeScope: ["server/src/modules/auth.ts"],
            acceptanceCriteria: ["Integration test passes"],
          },
        ],
      }),
      "```",
    ].join("\n");

    const plan = parseTaskPlan(raw, "fallback");
    expect(plan.summary).toBe("Implement OTP rate limiting");
    expect(plan.workPackages).toHaveLength(1);
    expect(plan.workPackages[0]?.id).toBe("WP-1");
  });
});
