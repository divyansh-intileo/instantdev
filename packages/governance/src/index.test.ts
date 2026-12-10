import { describe, expect, it } from "vitest";
import { PolicyRulesSchema, type ResourceRecord } from "@aigov/schemas";
import { evaluateRequest, isValidLuhn, isValidVerhoeff, scanText } from "./index.js";

describe("@aigov/governance DLP & Policy", () => {
  it("blocks secrets in prompts", () => {
    const res = scanText("Here is my key sk-ant-api03-secretkey1234567890");
    expect(res.highest_action).toBe("block");
    expect(res.findings[0]?.category).toBe("secret");
    expect(res.redacted_text).toContain("[REDACTED_SECRET]");
  });

  it("distinguishes Luhn-valid vs Luhn-invalid card numbers", () => {
    expect(isValidLuhn("4111111111111111")).toBe(true);
    expect(isValidLuhn("4111111111111112")).toBe(false);

    const valid = scanText("Card 4111111111111111");
    expect(valid.findings.some((f) => f.category === "card_number")).toBe(true);

    const invalid = scanText("Order 4111111111111112");
    expect(invalid.findings.some((f) => f.category === "card_number")).toBe(false);
  });

  it("distinguishes Verhoeff-valid vs invalid Aadhaar numbers", () => {
    // 234567890124 is Verhoeff-valid (23456789012 + check digit 4)
    expect(isValidVerhoeff("234567890124")).toBe(true);
    expect(isValidVerhoeff("234567890120")).toBe(false);

    const panAndIfsc = scanText("PAN ABCDE1234F IFSC HDFC0001234 UPI user@okicici");
    expect(panAndIfsc.findings.map((f) => f.category)).toEqual(["pan", "ifsc", "upi_vpa"]);
  });

  it("blocks local-only financial data on cloud models and enforces budgets", () => {
    const cloudResource: ResourceRecord = {
      resource_id: "res_claude",
      alias: "my-claude",
      kind: "cloud_model",
      provider: "anthropic",
      adapter_name: "@aigov/adapters-anthropic",
      adapter_version: "0.1.0",
      account_alias: "personal",
      scope: "personal",
      approval_state: "approved",
      allowed_data_classes: ["public", "internal"],
      models: [{ name: "claude-3-7-sonnet" }],
    };

    const policy = PolicyRulesSchema.parse({ daily_token_limit: 1000 });
    const dlp = scanText("My PAN is ABCDE1234F");

    const decision = evaluateRequest({
      resource: cloudResource,
      dlp,
      policy,
      dailyTokensUsed: 100,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons[0]).toContain("local-only");

    const budgetBlocked = evaluateRequest({
      resource: cloudResource,
      dlp: scanText("Hello world"),
      policy,
      dailyTokensUsed: 1000,
    });
    expect(budgetBlocked.allowed).toBe(false);
    expect(budgetBlocked.reasons[0]).toContain("Daily token limit");
  });
});
