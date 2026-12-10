import { describe, expect, it } from "vitest";
import {
  ContinuationContextPackSchema,
  parseModelTarget,
  PolicyRulesSchema,
} from "./index.js";

describe("@aigov/schemas", () => {
  it("parses provider:model on the first colon only", () => {
    expect(parseModelTarget("ollama:llama3.1:8b")).toEqual({
      provider: "ollama",
      model: "llama3.1:8b",
    });
    expect(parseModelTarget("anthropic:claude-3-7-sonnet")).toEqual({
      provider: "anthropic",
      model: "claude-3-7-sonnet",
    });
    expect(() => parseModelTarget("invalid")).toThrow();
    expect(() => parseModelTarget(":missing-provider")).toThrow();
    expect(() => parseModelTarget("missing-model:")).toThrow();
  });

  it("defaults content_logging_enabled to false (D6)", () => {
    const parsed = PolicyRulesSchema.parse({});
    expect(parsed.content_logging_enabled).toBe(false);
    expect(parsed.allow_unapproved_personal_cloud).toBe(false);
  });

  it("validates ContinuationContextPack without credentials", () => {
    const pack = ContinuationContextPackSchema.parse({
      pack_version: "1.0",
      task_id: "tsk_123",
      created_at: "2026-12-02T07:50:00Z",
      goal: "Implement hash-chained audit store",
      constraints: ["ESM only", "No raw prompt text in audit"],
      decisions: ["Use SHA-256 chain"],
      rejected_approaches: ["Plain JSON array"],
      completed_work: ["Defined schema"],
      pending_work: ["Implement writer"],
      artefacts: [
        {
          path: "packages/schemas/src/index.ts",
          sha256: "a".repeat(64),
        },
      ],
      acceptance_criteria: ["aigov audit verify detects 1-byte tamper"],
      active_policy_ref: "pol_v12",
      next_safe_action: "Write unit tests for tamper detection",
    });
    expect(pack.task_id).toBe("tsk_123");
  });
});
