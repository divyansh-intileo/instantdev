import path from "node:path";
import {
  PolicyRulesSchema,
  type ApprovalClass,
  type PolicyRules,
} from "@aigov/schemas";

export type PolicyLayerName = "org" | "project" | "repo" | "task";

export interface PolicyLayerInput {
  layer: PolicyLayerName;
  rules: Partial<PolicyRules>;
}

export interface PolicyTraceEntry {
  field: keyof PolicyRules;
  layer: PolicyLayerName;
  effective_value: unknown;
}

/**
 * Merge layered policies (`org -> project -> repo -> task`).
 * Invariant (H-002): lower layers may only NARROW permissions, never widen.
 */
export function mergePolicies(layers: PolicyLayerInput[]): {
  effective: PolicyRules;
  trace: PolicyTraceEntry[];
} {
  const effective: PolicyRules = PolicyRulesSchema.parse({});
  const trace: PolicyTraceEntry[] = [];

  for (const { layer, rules } of layers) {
    if (rules.allowed_providers !== undefined) {
      if (effective.allowed_providers === undefined) {
        effective.allowed_providers = [...rules.allowed_providers];
      } else {
        const nextSet = new Set(rules.allowed_providers);
        effective.allowed_providers = effective.allowed_providers.filter((p) =>
          nextSet.has(p)
        );
      }
      trace.push({
        field: "allowed_providers",
        layer,
        effective_value: effective.allowed_providers,
      });
    }

    if (rules.blocked_providers && rules.blocked_providers.length > 0) {
      effective.blocked_providers = Array.from(
        new Set([...effective.blocked_providers, ...rules.blocked_providers])
      );
      trace.push({
        field: "blocked_providers",
        layer,
        effective_value: effective.blocked_providers,
      });
    }

    if (rules.require_human_approval_for) {
      effective.require_human_approval_for = Array.from(
        new Set([
          ...effective.require_human_approval_for,
          ...rules.require_human_approval_for,
        ])
      );
      trace.push({
        field: "require_human_approval_for",
        layer,
        effective_value: effective.require_human_approval_for,
      });
    }

    if (rules.content_logging_enabled !== undefined) {
      // Narrow-only: only true if explicitly enabled without being disabled
      effective.content_logging_enabled =
        effective.content_logging_enabled && rules.content_logging_enabled;
      trace.push({
        field: "content_logging_enabled",
        layer,
        effective_value: effective.content_logging_enabled,
      });
    }

    if (rules.allow_unapproved_personal_cloud !== undefined) {
      effective.allow_unapproved_personal_cloud =
        effective.allow_unapproved_personal_cloud &&
        rules.allow_unapproved_personal_cloud;
      trace.push({
        field: "allow_unapproved_personal_cloud",
        layer,
        effective_value: effective.allow_unapproved_personal_cloud,
      });
    }

    if (rules.daily_budget_usd !== undefined) {
      effective.daily_budget_usd =
        effective.daily_budget_usd === undefined
          ? rules.daily_budget_usd
          : Math.min(effective.daily_budget_usd, rules.daily_budget_usd);
      trace.push({
        field: "daily_budget_usd",
        layer,
        effective_value: effective.daily_budget_usd,
      });
    }

    if (rules.daily_token_limit !== undefined) {
      effective.daily_token_limit =
        effective.daily_token_limit === undefined
          ? rules.daily_token_limit
          : Math.min(effective.daily_token_limit, rules.daily_token_limit);
      trace.push({
        field: "daily_token_limit",
        layer,
        effective_value: effective.daily_token_limit,
      });
    }
  }

  return { effective, trace };
}

export interface ToolGovernanceInput {
  approval_class: ApprovalClass;
  policy: PolicyRules;
  command?: string;
  targetPath?: string;
  allowedRoots?: string[];
  networkHost?: string;
  allowedHosts?: string[];
  humanApproved?: boolean;
}

export interface ToolGovernanceDecision {
  allowed: boolean;
  requires_approval: boolean;
  reasons: string[];
}

const SHELL_BYPASS_PATTERNS = [
  /(?:^|\s)(?:sh|bash|zsh|dash)\s+-c\b/i,
  /`[^`]+`/,
  /\$\([^)]+\)/,
  /;\s*rm\s+-rf\b/i,
  /\|\s*(?:sh|bash)\b/i,
];

/**
 * Evaluate command, filesystem, and network egress governance (H-001, H-003).
 * Blocks shell wrapper bypasses and path traversal outside allowedRoots.
 */
export function evaluateToolProposal(
  input: ToolGovernanceInput
): ToolGovernanceDecision {
  const reasons: string[] = [];

  if (input.command) {
    for (const pat of SHELL_BYPASS_PATTERNS) {
      if (pat.test(input.command)) {
        reasons.push(
          `Command rejected: shell indirection/bypass pattern detected (${pat.source}).`
        );
      }
    }
  }

  if (input.targetPath && input.allowedRoots && input.allowedRoots.length > 0) {
    const resolvedTarget = path.resolve(input.targetPath);
    const inAllowedRoot = input.allowedRoots.some((root) => {
      const resolvedRoot = path.resolve(root);
      return (
        resolvedTarget === resolvedRoot ||
        resolvedTarget.startsWith(resolvedRoot + path.sep)
      );
    });
    if (!inAllowedRoot) {
      reasons.push(
        `Filesystem path "${input.targetPath}" is outside allowed roots.`
      );
    }
  }

  if (input.networkHost && input.allowedHosts) {
    if (!input.allowedHosts.includes(input.networkHost)) {
      reasons.push(
        `Network egress to "${input.networkHost}" is not in allowedHosts.`
      );
    }
  }

  const requiresApproval =
    input.policy.require_human_approval_for.includes(input.approval_class) ||
    input.approval_class === "policy_change";

  if (requiresApproval && !input.humanApproved) {
    reasons.push(
      `Approval class "${input.approval_class}" requires explicit human approval.`
    );
  }

  return {
    allowed: reasons.length === 0,
    requires_approval: requiresApproval && !input.humanApproved,
    reasons,
  };
}
