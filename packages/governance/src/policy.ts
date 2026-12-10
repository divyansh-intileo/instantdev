import type { PolicyRules, ResourceRecord, SignedPolicyBundle } from "@aigov/schemas";
import type { DlpScanResult } from "./dlp.js";

export interface PolicyEvaluationInput {
  resource: ResourceRecord;
  dlp: DlpScanResult;
  policy: PolicyRules;
  bundle?: SignedPolicyBundle | null;
  now?: Date;
  dailyTokensUsed?: number;
}

export interface PolicyDecision {
  allowed: boolean;
  reasons: string[];
  use_redacted_content: boolean;
}

/**
 * Evaluate a request against layered policy, offline bundle validity,
 * resource approval state, data class gating, and daily token budgets.
 */
export function evaluateRequest(input: PolicyEvaluationInput): PolicyDecision {
  const reasons: string[] = [];
  const now = input.now ?? new Date();
  const { resource, dlp, policy, bundle } = input;

  if (dlp.highest_action === "block") {
    reasons.push("DLP blocked request: detected secret material.");
  }

  if (resource.approval_state === "denied" || resource.approval_state === "revoked") {
    reasons.push(`Resource "${resource.alias}" is ${resource.approval_state}.`);
  }

  if (
    resource.kind === "cloud_model" &&
    resource.scope === "personal" &&
    resource.approval_state === "pending" &&
    !policy.allow_unapproved_personal_cloud
  ) {
    reasons.push(
      `Unapproved personal cloud resource "${resource.alias}" cannot be used under current policy.`
    );
  }

  // Offline bundle expiry check: cloud connections stop when bundle expires (D10)
  if (bundle && resource.kind === "cloud_model") {
    const expiresAt = Date.parse(bundle.expires_at);
    if (!Number.isFinite(expiresAt) || now.getTime() >= expiresAt) {
      reasons.push("Signed policy bundle has expired; cloud model dispatch is blocked.");
    }
  }

  if (policy.blocked_providers.includes(resource.provider)) {
    reasons.push(`Provider "${resource.provider}" is blocked by policy.`);
  }

  if (
    policy.allowed_providers &&
    policy.allowed_providers.length > 0 &&
    !policy.allowed_providers.includes(resource.provider)
  ) {
    reasons.push(`Provider "${resource.provider}" is not in allowed_providers.`);
  }

  // Data-class gating: local_only findings cannot go to cloud_model raw
  let useRedacted = false;
  if (resource.kind === "cloud_model" && dlp.highest_action === "local_only") {
    if (!resource.allowed_data_classes.includes(dlp.data_class)) {
      reasons.push(
        `Data class "${dlp.data_class}" is local-only and not permitted on cloud resource "${resource.alias}".`
      );
    } else {
      useRedacted = true;
    }
  } else if (dlp.highest_action === "redact") {
    useRedacted = true;
  }

  if (
    policy.daily_token_limit !== undefined &&
    (input.dailyTokensUsed ?? 0) >= policy.daily_token_limit
  ) {
    reasons.push(
      `Daily token limit (${policy.daily_token_limit}) reached (${input.dailyTokensUsed} used).`
    );
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    use_redacted_content: useRedacted,
  };
}
