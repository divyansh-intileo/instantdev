import { describe, expect, it } from "vitest";
import {
  can,
  classifyPromptTaskType,
  formatEventSummary,
  LoginSchema,
  PolicyRulesSchema,
  RegisterSchema,
  scopesForRole,
  SubmitPromptSchema,
  WsClientMessageSchema,
} from "./index.js";

describe("@instantdev/shared", () => {
  it("enforces RBAC matrix and policy narrowing", () => {
    expect(can("owner", "org:manage")).toBe(true);
    expect(can("admin", "model:authorise")).toBe(true);
    expect(can("team_lead", "team:manage_budgets")).toBe(true);
    expect(can("team_lead", "org:manage")).toBe(false);
    expect(can("developer", "task:run")).toBe(true);
    expect(can("developer", "model:authorise")).toBe(false);
    expect(can("auditor", "audit:export")).toBe(true);
    expect(can("auditor", "task:run")).toBe(false);
    expect(can("viewer", "task:read")).toBe(true);
    expect(can("viewer", "task:run")).toBe(false);

    // Narrowing never widens
    expect(can("developer", "task:run", ["task:read"])).toBe(false);
    expect(can("viewer", "task:run", ["task:run"])).toBe(false);
    expect(scopesForRole("viewer")).toContain("task:read");
  });

  it("validates auth and prompt schemas strictly", () => {
    expect(
      RegisterSchema.safeParse({
        email: "dev@example.com",
        password: "strong-password-123",
        name: "Divyansh",
      }).success
    ).toBe(true);

    expect(
      LoginSchema.safeParse({
        email: "dev@example.com",
        password: "secret",
        extraField: true,
      }).success
    ).toBe(false);

    expect(
      SubmitPromptSchema.safeParse({
        textMasked: "add OTP resend limit",
        promptHash: "a".repeat(32),
        cacheKey: "b".repeat(32),
        repoTreeHash: "c".repeat(32),
      }).success
    ).toBe(true);
  });

  it("formats plain-language event summaries and validates WS messages", () => {
    const summary = formatEventSummary("file.read", {
      path: "src/auth/otp.ts",
    });
    expect(summary.text).toBe("Reading src/auth/otp.ts");

    expect(
      WsClientMessageSchema.safeParse({
        op: "sub",
        channel: "task:t1",
        lastSeq: 120,
      }).success
    ).toBe(true);
  });

  it("classifies prompt task types deterministically and validates taskRoutingRules", () => {
    expect(classifyPromptTaskType("audit auth routes for CSRF and SQLi injection").taskType).toBe(
      "security_audit"
    );
    expect(classifyPromptTaskType("create an architecture plan and PRD").taskType).toBe("planning");
    expect(classifyPromptTaskType("fix the crash bug in OTP verification").taskType).toBe("bug_fix");
    expect(classifyPromptTaskType("update React dashboard modal CSS layout").taskType).toBe(
      "frontend"
    );
    expect(classifyPromptTaskType("add express API endpoint and mongo schema").taskType).toBe(
      "backend"
    );
    expect(classifyPromptTaskType("explain and summarize the README guide").taskType).toBe("docs");
    expect(classifyPromptTaskType("hello there").taskType).toBe("general");

    const parsedPolicy = PolicyRulesSchema.safeParse({
      allowedModels: ["claude-sonnet-4-20250514", "gemini-3.8-flash"],
      taskRoutingRules: [
        { taskType: "frontend", preferredModel: "gemini-3.8-flash" },
        { taskType: "security_audit", preferredModel: "claude-sonnet-4-20250514" },
      ],
    });
    expect(parsedPolicy.success).toBe(true);
  });
});
