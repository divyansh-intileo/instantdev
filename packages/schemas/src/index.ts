import { z } from "zod";

export const DataClassSchema = z.enum([
  "public",
  "internal",
  "confidential",
  "restricted",
  "financial",
  "personal",
]);
export type DataClass = z.infer<typeof DataClassSchema>;

export const ApprovalClassSchema = z.enum([
  "read_only",
  "local_edits",
  "commit_pr",
  "dependency_change",
  "migration",
  "infra",
  "deploy",
  "secrets_privilege",
  "policy_change",
]);
export type ApprovalClass = z.infer<typeof ApprovalClassSchema>;

export const ResourceScopeSchema = z.enum(["personal", "org_shared"]);
export const ResourceApprovalStateSchema = z.enum([
  "pending",
  "approved",
  "denied",
  "revoked",
]);
export const ResourceKindSchema = z.enum([
  "local_llm",
  "cloud_model",
  "coding_agent",
]);

export const ResourceRecordSchema = z.object({
  resource_id: z.string().min(1),
  alias: z.string().min(1),
  kind: ResourceKindSchema,
  provider: z.string().min(1),
  endpoint_region: z.string().optional(),
  adapter_name: z.string().min(1),
  adapter_version: z.string().min(1),
  account_alias: z.string().min(1).nullable(),
  scope: ResourceScopeSchema,
  approval_state: ResourceApprovalStateSchema,
  allowed_data_classes: z.array(DataClassSchema),
  models: z.array(
    z.object({
      name: z.string().min(1),
      version: z.string().optional(),
      context_limit: z.number().int().positive().optional(),
      output_limit: z.number().int().positive().optional(),
    })
  ),
});
export type ResourceRecord = z.infer<typeof ResourceRecordSchema>;

export const PolicyLayerNameSchema = z.enum(["org", "project", "repo", "task"]);

export const PolicyRulesSchema = z.object({
  allowed_providers: z.array(z.string()).optional(),
  blocked_providers: z.array(z.string()).default([]),
  allowed_data_classes_by_kind: z
    .object({
      local_llm: z.array(DataClassSchema),
      cloud_model: z.array(DataClassSchema),
      coding_agent: z.array(DataClassSchema),
    })
    .optional(),
  require_human_approval_for: z.array(ApprovalClassSchema).default([
    "commit_pr",
    "dependency_change",
    "migration",
    "infra",
    "deploy",
    "secrets_privilege",
    "policy_change",
  ]),
  content_logging_enabled: z.boolean().default(false),
  allow_unapproved_personal_cloud: z.boolean().default(false),
  daily_budget_usd: z.number().nonnegative().optional(),
  daily_token_limit: z.number().int().nonnegative().optional(),
});
export type PolicyRules = z.infer<typeof PolicyRulesSchema>;

export const SignedPolicyBundleSchema = z.object({
  bundle_id: z.string().min(1),
  org_id: z.string().min(1),
  policy_version: z.string().min(1),
  issued_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  algorithm: z.literal("Ed25519"),
  key_id: z.string().min(1),
  payload: z.object({
    rules: PolicyRulesSchema,
    resource_allowlist: z.array(z.string()),
  }),
  signature: z.string().min(1),
});
export type SignedPolicyBundle = z.infer<typeof SignedPolicyBundleSchema>;

export const ContinuationPackArtefactSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  summary: z.string().optional(),
});

export const ContinuationContextPackSchema = z.object({
  pack_version: z.literal("1.0"),
  task_id: z.string().min(1),
  created_at: z.string().datetime(),
  goal: z.string().min(1),
  constraints: z.array(z.string()),
  decisions: z.array(z.string()),
  rejected_approaches: z.array(z.string()),
  completed_work: z.array(z.string()),
  pending_work: z.array(z.string()),
  artefacts: z.array(ContinuationPackArtefactSchema),
  acceptance_criteria: z.array(z.string()),
  active_policy_ref: z.string().min(1),
  next_safe_action: z.string().min(1),
});
export type ContinuationContextPack = z.infer<typeof ContinuationContextPackSchema>;

export const MetricSourceSchema = z.enum(["provider_reported", "estimated"]);

export const UsageRecordSchema = z.object({
  usage_id: z.string().min(1),
  timestamp: z.string().datetime(),
  task_id: z.string().min(1),
  session_id: z.string().min(1),
  attempt_id: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  account_alias: z.string().nullable(),
  input_tokens: z.number().int().nonnegative(),
  cached_input_tokens: z.number().int().nonnegative().default(0),
  output_tokens: z.number().int().nonnegative(),
  token_source: MetricSourceSchema,
  cost_usd: z.number().nonnegative().nullable(),
  cost_source: z.enum(["billed", "declared", "unavailable"]),
  duration_ms: z.number().int().nonnegative(),
});
export type UsageRecord = z.infer<typeof UsageRecordSchema>;

export const AuditEventTypeSchema = z.enum([
  "session.start",
  "session.end",
  "request.evaluated",
  "routing.decision",
  "model.switch",
  "approval.requested",
  "approval.resolved",
  "tool.proposed",
  "tool.outcome",
  "output.flagged",
  "budget.blocked",
  "policy.changed",
  "verification.result",
]);

export const AuditEventSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
  prev_hash: z.string().regex(/^[a-f0-9]{64}$/),
  event_type: AuditEventTypeSchema,
  actor: z.string().min(1),
  source: z.string().min(1),
  task_id: z.string().min(1).nullable(),
  session_id: z.string().min(1).nullable(),
  attempt_id: z.string().min(1).nullable(),
  provider_version: z.string().nullable(),
  payload_hash: z.string().regex(/^[a-f0-9]{64}$/),
  findings: z.array(z.string()).default([]),
  record_hash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

/**
 * Parse `provider:model` on the FIRST colon only, preserving model tags
 * such as `ollama:llama3.1:8b`.
 */
export function parseModelTarget(target: string): {
  provider: string;
  model: string;
} {
  const idx = target.indexOf(":");
  if (idx <= 0 || idx === target.length - 1) {
    throw new Error(
      `Invalid model target "${target}". Expected "<provider>:<model>".`
    );
  }
  return {
    provider: target.slice(0, idx),
    model: target.slice(idx + 1),
  };
}
