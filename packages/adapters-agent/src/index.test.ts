import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContinuationContextPack } from "@aigov/schemas";
import { AntigravityAgentAdapter, CursorAgentAdapter } from "./index.js";

describe("@aigov/adapters-agent", () => {
  it("exports and imports Continuation Packs for Cursor and Antigravity without secrets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aigov-agent-"));
    const pack: ContinuationContextPack = {
      pack_version: "1.0",
      task_id: "tsk_agent_1",
      created_at: "2026-12-02T08:00:00.000Z",
      goal: "Hand off verified context",
      constraints: ["No credentials in pack"],
      decisions: ["Use ESM"],
      rejected_approaches: [],
      completed_work: ["Phase 4 verified"],
      pending_work: ["Review PR"],
      artefacts: [],
      acceptance_criteria: ["All tests pass"],
      active_policy_ref: "pol_v1",
      next_safe_action: "Run vitest",
    };

    const cursor = new CursorAgentAdapter();
    const { handoff_file } = await cursor.exportContinuationPack(pack, tmpDir);
    const imported = await new AntigravityAgentAdapter().importContinuationPack(
      handoff_file
    );
    expect(imported.task_id).toBe("tsk_agent_1");

    // Negative test: refuse pack containing secrets
    await expect(
      cursor.exportContinuationPack(
        { ...pack, goal: "Use sk-ant-api03-secretkey1234567890" },
        tmpDir
      )
    ).rejects.toThrow("secret material detected");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
