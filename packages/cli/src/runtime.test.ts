import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeProvider, type FakeProviderServer } from "@aigov/testkit";
import { MemoryVault } from "@aigov/vault";
import { AigovRuntime } from "./runtime.js";

describe("@aigov/cli end-to-end governed flow", () => {
  let server: FakeProviderServer;
  let tmpDir: string;
  let rt: AigovRuntime;

  beforeAll(async () => {
    server = await startFakeProvider();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aigov-cli-"));
    rt = new AigovRuntime({ homeDir: tmpDir, vault: new MemoryVault() });
    rt.initConfig();
  });

  afterAll(async () => {
    rt.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await server.close();
  });

  it("runs governed ask against local LLM, records usage, and verifies audit chain", async () => {
    await rt.addLocalResource({
      alias: "ollama",
      provider: "ollama",
      endpoint: server.url,
      model: "llama3.1:8b",
    });

    const res = await rt.executeAsk({
      prompt: "Explain hash chains briefly.",
      target: "ollama:llama3.1:8b",
    });

    expect(res.content).toBe("Hello from fake provider.");
    expect(res.token_source).toBe("provider_reported");
    expect(rt.audit.verify().valid).toBe(true);
    expect(rt.store.summarizeUsageByModel()[0]?.attempts).toBe(1);
  });

  it("blocks prompts containing secrets before dispatch", async () => {
    await expect(
      rt.executeAsk({
        prompt: "My key is sk-ant-api03-secretkey1234567890",
        target: "ollama:llama3.1:8b",
      })
    ).rejects.toThrow("Governance blocked request");
  });

  it("compacts session, builds Continuation Pack, and switches models with audit event", async () => {
    await rt.addClaudeResource({
      alias: "anthropic",
      apiKey: "sk-ant-fake-key-for-test-only",
      model: "claude-3-7-sonnet",
      baseUrl: server.url,
    });

    const first = await rt.executeAsk({
      prompt: "Turn 1: My email is dev@example.com",
      target: "ollama:llama3.1:8b",
    });
    await rt.executeAsk({
      prompt: "Turn 2: Summarize status",
      target: "ollama:llama3.1:8b",
      sessionId: first.session_id,
    });

    const compacted = rt.compactSession(first.session_id, 2, ["Never leak PII"]);
    expect(compacted.compacted_message_ids.length).toBe(2);
    expect(compacted.preserved_clauses_verified).toBe(true);

    const switched = rt.switchModel({
      sessionId: first.session_id,
      toTarget: "anthropic:claude-3-7-sonnet",
      reason: "Phase 2 cross-provider test",
    });
    expect(switched.from).toBe("ollama:llama3.1:8b");
    expect(switched.to).toBe("anthropic:claude-3-7-sonnet");
    expect(switched.pack.pack_version).toBe("1.0");

    // Verify cloud target only sees redacted email in assembled messages
    const cloudMsgs = rt.store.assembleMessagesForTarget(
      first.session_id,
      "cloud_model"
    );
    expect(JSON.stringify(cloudMsgs)).not.toContain("dev@example.com");

    const resumed = await rt.executeAsk({
      prompt: "Turn 3: Continue on Claude",
      target: "anthropic:claude-3-7-sonnet",
      sessionId: first.session_id,
    });
    expect(resumed.provider).toBe("anthropic");
    expect(rt.audit.verify().valid).toBe(true);
  });

  it("registers Antigravity coding agent and exports/imports Continuation Pack", async () => {
    const rec = await rt.addAgentResource({
      tool: "antigravity",
      alias: "antigravity",
      workspaceDir: tmpDir,
    });
    expect(rec.kind).toBe("coding_agent");

    const askRes = await rt.executeAsk({
      prompt: "Prepare handoff for Antigravity",
      target: "ollama:llama3.1:8b",
    });
    const { handoff_file } = await rt.exportAgentHandoff({
      tool: "antigravity",
      sessionId: askRes.session_id,
      workspaceDir: tmpDir,
    });
    const imported = await rt.importAgentHandoff("antigravity", handoff_file);
    expect(imported.task_id).toBe(askRes.task_id);
  });
});
