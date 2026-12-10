import { describe, expect, it } from "vitest";
import { PolicyRulesSchema, type ResourceRecord } from "@aigov/schemas";
import { resolveFallback, routeRequest, type RegistryEntry } from "./index.js";

function makeEntry(overrides: Partial<ResourceRecord>): RegistryEntry {
  return {
    resource: {
      resource_id: "res_1",
      alias: "ollama",
      kind: "local_llm",
      provider: "ollama",
      adapter_name: "@aigov/adapters-openai",
      adapter_version: "0.1.0",
      account_alias: null,
      scope: "personal",
      approval_state: "approved",
      allowed_data_classes: ["public", "internal", "restricted"],
      models: [{ name: "llama3.1:8b" }],
      ...overrides,
    },
    health_status: "healthy",
    last_checked_at: "2026-12-02T00:00:00Z",
  };
}

describe("@aigov/router", () => {
  it("excludes ineligible resources via hard policy filters and explains selection", () => {
    const entries: RegistryEntry[] = [
      makeEntry({
        resource_id: "res_local",
        alias: "ollama",
        provider: "ollama",
        kind: "local_llm",
        allowed_data_classes: ["public", "internal", "restricted"],
        models: [{ name: "llama3.1:8b" }],
      }),
      makeEntry({
        resource_id: "res_cloud",
        alias: "claude",
        provider: "anthropic",
        kind: "cloud_model",
        allowed_data_classes: ["public", "internal"],
        models: [{ name: "claude-3-7-sonnet" }],
      }),
    ];

    const decision = routeRequest({
      entries,
      dataClass: "restricted",
      policy: PolicyRulesSchema.parse({}),
    });

    expect(decision.selected?.target).toBe("ollama:llama3.1:8b");
    expect(decision.exclusions).toHaveLength(1);
    expect(decision.exclusions[0]?.provider).toBe("anthropic");
  });

  it("never performs silent failover: routing permission does not imply fallback permission (E-007)", () => {
    const entries: RegistryEntry[] = [
      makeEntry({
        resource_id: "res_local",
        alias: "ollama",
        provider: "ollama",
        models: [{ name: "llama3.1:8b" }],
      }),
      makeEntry({
        resource_id: "res_cloud",
        alias: "claude",
        provider: "anthropic",
        kind: "cloud_model",
        allowed_data_classes: ["public", "internal"],
        models: [{ name: "claude-3-7-sonnet" }],
      }),
    ];

    const routing = routeRequest({
      entries,
      dataClass: "internal",
      policy: PolicyRulesSchema.parse({}),
    });

    // Without explicit human authorization, fallback must pause and ask
    const paused = resolveFallback({
      failedTarget: "ollama:llama3.1:8b",
      errorMessage: "Connection refused",
      routing,
    });
    expect(paused.status).toBe("paused_for_human");
    expect(paused.requires_human_approval).toBe(true);
    if (paused.status === "paused_for_human") {
      expect(paused.suggested_targets).toContain("anthropic:claude-3-7-sonnet");
    }

    // With explicit human authorization, fallback proceeds to eligible target
    const authorized = resolveFallback({
      failedTarget: "ollama:llama3.1:8b",
      errorMessage: "Connection refused",
      routing,
      humanAuthorizedTarget: "anthropic:claude-3-7-sonnet",
    });
    expect(authorized.status).toBe("authorized");
  });
});
