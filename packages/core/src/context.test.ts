import { describe, expect, it } from "vitest";
import {
  allocateTokenBudget,
  buildContinuationPack,
  compactMessagesStructured,
  computeContextHealth,
  dedupeAndTrimMessages,
  lexicalExcerpt,
} from "./context.js";

describe("@aigov/core context engine", () => {
  it("allocates stage-aware token budget reserving output and verification headroom", () => {
    const budget = allocateTokenBudget(10000);
    expect(budget.output_reserve).toBe(2000);
    expect(budget.verification_reserve).toBe(1000);
    expect(budget.available_input_budget).toBe(7000);
  });

  it("deduplicates repeated system prompts and truncates oversized messages", () => {
    const res = dedupeAndTrimMessages(
      [
        { id: "m1", role: "system", content: "Follow policy strictly." },
        { id: "m2", role: "system", content: "Follow policy strictly." },
        { id: "m3", role: "tool", content: "x".repeat(5000) },
      ],
      1000
    );
    expect(res.messages).toHaveLength(2);
    expect(res.messages[1]?.content).toContain("full content in message m3");
    expect(res.saved_chars).toBeGreaterThan(3500);
  });

  it("extracts lexical excerpts rather than dumping full files", () => {
    const file = [
      "line 1: header",
      "line 2: setup",
      "line 3: const verifyChain = true;",
      "line 4: return verifyChain;",
      "line 5: footer",
    ].join("\n");
    const excerpt = lexicalExcerpt("audit.ts", file, ["verifyChain"], 1);
    expect(excerpt).toContain("audit.ts:2-5");
    expect(excerpt).toContain("verifyChain");
  });

  it("compacts messages with provenance and verbatim-preservation checks", () => {
    const result = compactMessagesStructured({
      olderMessages: [
        { id: "m1", role: "user", content: "Build the CLI" },
        { id: "m2", role: "assistant", content: "Starting with schemas" },
      ],
      verbatimPreserve: ["Never log secrets", "ESM only"],
    });
    expect(result.preserved_clauses_verified).toBe(true);
    expect(result.compacted_message_ids).toEqual(["m1", "m2"]);
    expect(result.summary_text).toContain("[m1]");
  });

  it("computes inspectable context health signals and builds Continuation Pack", () => {
    const health = computeContextHealth({
      messages: [
        { role: "user", content: "Hello" },
        { role: "user", content: "Hello" },
      ],
      contextLimit: 8192,
    });
    expect(health.repeated_question_rate).toBe(0.5);
    expect(health.needs_compaction).toBe(false);

    const pack = buildContinuationPack({
      task_id: "tsk_1",
      goal: "Switch from Ollama to Claude safely",
      active_policy_ref: "pol_v1",
      next_safe_action: "Run verification suite",
    });
    expect(pack.pack_version).toBe("1.0");
  });
});
