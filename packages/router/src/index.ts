import type {
  DataClass,
  PolicyRules,
  ResourceRecord,
  SignedPolicyBundle,
} from "@aigov/schemas";

export type HealthStatus = "healthy" | "degraded" | "down" | "unknown";

export interface RegistryEntry {
  resource: ResourceRecord;
  health_status: HealthStatus;
  last_checked_at: string | null;
  deprecated?: boolean;
}

export interface RoutingCandidate {
  target: string;
  resource_alias: string;
  provider: string;
  model: string;
  score: number;
  score_breakdown: string[];
}

export interface RoutingExclusion {
  resource_alias: string;
  provider: string;
  reasons: string[];
}

export interface RoutingDecision {
  selected: RoutingCandidate | null;
  candidates: RoutingCandidate[];
  exclusions: RoutingExclusion[];
  reason: string;
}

export interface RouteInput {
  entries: RegistryEntry[];
  dataClass: DataClass;
  policy: PolicyRules;
  bundle?: SignedPolicyBundle | null;
  dailyTokensUsed?: number;
  preferredTarget?: string;
  now?: Date;
}

/**
 * Deterministic, policy-bounded router (E-002, E-003, E-005).
 * Hard policy constraints are filters, never soft scores.
 */
export function routeRequest(input: RouteInput): RoutingDecision {
  const now = input.now ?? new Date();
  const exclusions: RoutingExclusion[] = [];
  const candidates: RoutingCandidate[] = [];

  if (
    input.policy.daily_token_limit !== undefined &&
    (input.dailyTokensUsed ?? 0) >= input.policy.daily_token_limit
  ) {
    return {
      selected: null,
      candidates: [],
      exclusions: input.entries.map((e) => ({
        resource_alias: e.resource.alias,
        provider: e.resource.provider,
        reasons: ["Daily token budget exhausted"],
      })),
      reason: "Blocked: daily token budget exhausted.",
    };
  }

  for (const entry of input.entries) {
    const { resource } = entry;
    const reasons: string[] = [];

    if (entry.deprecated) {
      reasons.push("Resource is deprecated");
    }
    if (entry.health_status === "down") {
      reasons.push("Resource health is down");
    }
    if (
      resource.approval_state === "denied" ||
      resource.approval_state === "revoked"
    ) {
      reasons.push(`Approval state is ${resource.approval_state}`);
    }
    if (
      resource.kind === "cloud_model" &&
      resource.scope === "personal" &&
      resource.approval_state === "pending" &&
      !input.policy.allow_unapproved_personal_cloud
    ) {
      reasons.push("Unapproved personal cloud resource");
    }
    if (input.policy.blocked_providers.includes(resource.provider)) {
      reasons.push(`Provider "${resource.provider}" is blocked by policy`);
    }
    if (
      input.policy.allowed_providers &&
      input.policy.allowed_providers.length > 0 &&
      !input.policy.allowed_providers.includes(resource.provider)
    ) {
      reasons.push(`Provider "${resource.provider}" not in allowed_providers`);
    }
    if (input.bundle && resource.kind === "cloud_model") {
      const exp = Date.parse(input.bundle.expires_at);
      if (!Number.isFinite(exp) || now.getTime() >= exp) {
        reasons.push("Signed policy bundle expired (offline cloud block)");
      }
    }
    if (!resource.allowed_data_classes.includes(input.dataClass)) {
      reasons.push(`Data class "${input.dataClass}" not permitted on resource`);
    }

    if (reasons.length > 0) {
      exclusions.push({
        resource_alias: resource.alias,
        provider: resource.provider,
        reasons,
      });
      continue;
    }

    for (const model of resource.models) {
      const target = `${resource.provider}:${model.name}`;
      let score = 0;
      const breakdown: string[] = [];

      if (input.preferredTarget === target) {
        score += 100;
        breakdown.push("+100 preferredTarget");
      }
      if (resource.kind === "local_llm") {
        score += 20;
        breakdown.push("+20 local_llm privacy preference");
      }
      if (entry.health_status === "healthy") {
        score += 15;
        breakdown.push("+15 healthy");
      } else if (entry.health_status === "degraded") {
        score -= 10;
        breakdown.push("-10 degraded");
      }
      if (model.context_limit && model.context_limit >= 32768) {
        score += 5;
        breakdown.push("+5 high context");
      }

      candidates.push({
        target,
        resource_alias: resource.alias,
        provider: resource.provider,
        model: model.name,
        score,
        score_breakdown: breakdown,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.target.localeCompare(b.target));
  const selected = candidates[0] ?? null;

  return {
    selected,
    candidates,
    exclusions,
    reason: selected
      ? `Selected ${selected.target} (score ${selected.score}: ${selected.score_breakdown.join(", ") || "baseline"})`
      : "No eligible resource matched policy and data-class constraints.",
  };
}

export type FallbackResolution =
  | {
      status: "paused_for_human";
      requires_human_approval: true;
      failed_target: string;
      error: string;
      suggested_targets: string[];
    }
  | {
      status: "authorized";
      requires_human_approval: false;
      failed_target: string;
      fallback_target: string;
    };

/**
 * Fallback authority (E-006, E-007):
 * Routing permission NEVER implies fallback permission. On failure, pause,
 * preserve state, and require explicit human authorisation for a specific target.
 */
export function resolveFallback(opts: {
  failedTarget: string;
  errorMessage: string;
  routing: RoutingDecision;
  humanAuthorizedTarget?: string;
}): FallbackResolution {
  const eligibleAlternatives = opts.routing.candidates
    .map((c) => c.target)
    .filter((t) => t !== opts.failedTarget);

  if (!opts.humanAuthorizedTarget) {
    return {
      status: "paused_for_human",
      requires_human_approval: true,
      failed_target: opts.failedTarget,
      error: opts.errorMessage,
      suggested_targets: eligibleAlternatives,
    };
  }

  if (!eligibleAlternatives.includes(opts.humanAuthorizedTarget)) {
    throw new Error(
      `Fallback target "${opts.humanAuthorizedTarget}" is not eligible under current policy.`
    );
  }

  return {
    status: "authorized",
    requires_human_approval: false,
    failed_target: opts.failedTarget,
    fallback_target: opts.humanAuthorizedTarget,
  };
}
