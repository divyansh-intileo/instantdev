import { describe, expect, it } from "vitest";
import { PolicyRulesSchema } from "@aigov/schemas";
import { evaluateToolProposal, mergePolicies } from "./layered.js";

describe("@aigov/governance layered policy & tool governance", () => {
  it("narrows policy across layers and never widens (H-002)", () => {
    const { effective, trace } = mergePolicies([
      {
        layer: "org",
        rules: {
          allowed_providers: ["ollama", "anthropic"],
          daily_token_limit: 50000,
          content_logging_enabled: false,
        },
      },
      {
        layer: "project",
        rules: {
          // Attempting to widen allowed_providers with "openai" or raise token limit
          allowed_providers: ["ollama", "openai"],
          daily_token_limit: 100000,
          content_logging_enabled: true,
        },
      },
      {
        layer: "repo",
        rules: {
          daily_token_limit: 10000,
          blocked_providers: ["openai"],
        },
      },
    ]);

    expect(effective.allowed_providers).toEqual(["ollama"]);
    expect(effective.daily_token_limit).toBe(10000);
    expect(effective.content_logging_enabled).toBe(false);
    expect(effective.blocked_providers).toContain("openai");
    expect(trace.length).toBeGreaterThan(0);
  });

  it("blocks shell bypasses, path traversal, and unapproved high-risk classes (H-001)", () => {
    const policy = PolicyRulesSchema.parse({});

    const shellBypass = evaluateToolProposal({
      approval_class: "local_edits",
      policy,
      command: "sh -c 'rm -rf /tmp/x'",
    });
    expect(shellBypass.allowed).toBe(false);
    expect(shellBypass.reasons[0]).toContain("bypass");

    const traversal = evaluateToolProposal({
      approval_class: "local_edits",
      policy,
      targetPath: "/home/user/repo/../../etc/passwd",
      allowedRoots: ["/home/user/repo"],
    });
    expect(traversal.allowed).toBe(false);
    expect(traversal.reasons[0]).toContain("outside allowed roots");

    const needsApproval = evaluateToolProposal({
      approval_class: "deploy",
      policy,
      humanApproved: false,
    });
    expect(needsApproval.allowed).toBe(false);
    expect(needsApproval.requires_approval).toBe(true);

    const approved = evaluateToolProposal({
      approval_class: "deploy",
      policy,
      humanApproved: true,
    });
    expect(approved.allowed).toBe(true);
  });
});
