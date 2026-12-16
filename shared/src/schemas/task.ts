import { z } from "zod";
import { PolicyRulesSchema, TaskCategorySchema } from "./org.js";

export const TaskStatusSchema = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "blocked_model_limit",
  "paused",
  "paused_offline",
  "verified",
  "failed",
  "blocked",
  "cancelled",
]);

export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const EventTypeSchema = z.enum([
  "task.created",
  "plan.created",
  "file.read",
  "cmd.proposed",
  "approval.requested",
  "approval.decided",
  "file.edited",
  "test.started",
  "test.finished",
  "verify.result",
  "model.selected",
  "model.switched",
  "limit.hit",
  "context.checkpoint",
  "context.rollover",
  "cache.hit",
  "prompt.completed",
  "task.paused",
  "task.resumed",
  "task.cancelled",
  "task.failed",
]);

export type EventType = z.infer<typeof EventTypeSchema>;

export const ActorSchema = z.object({
  kind: z.enum(["user", "agent", "system"]),
  id: z.string(),
  label: z.string().optional(),
});

export type Actor = z.infer<typeof ActorSchema>;

export const CreateTaskSchema = z
  .object({
    projectId: z.string().min(1),
    title: z.string().min(1).max(200),
    spec: z.string().max(10_000).default(""),
    baseCommit: z.string().optional(),
    branch: z.string().optional(),
  })
  .strict();

export const ContextManifestEntrySchema = z.object({
  path: z.string().min(1),
  sha256: z.string().min(16),
  bytes: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
});

export const SubmitPromptSchema = z
  .object({
    textMasked: z.string().min(1).max(50_000),
    secretsMaskedCount: z.number().int().nonnegative().default(0),
    promptHash: z.string().min(16),
    cacheKey: z.string().min(16),
    repoTreeHash: z.string().min(16),
    requestedModel: z.string().optional(),
    autoRoute: z.boolean().default(false),
    noCache: z.boolean().default(false),
    contextManifest: z.array(ContextManifestEntrySchema).default([]),
    estimatedFullContextTokens: z.number().int().nonnegative().default(0),
    sentContextTokens: z.number().int().nonnegative().default(0),
  })
  .strict();

export const ExecutionContractSchema = z.object({
  promptId: z.string(),
  taskId: z.string(),
  seq: z.number().int().positive(),
  allowedModels: z.array(z.string()),
  selectedModel: z.string(),
  taskType: TaskCategorySchema.optional(),
  routingReason: z.string().optional(),
  allowedTools: z.array(z.string()),
  writePathAllowlist: z.array(z.string()),
  writePathDenylist: z.array(z.string()),
  requireApprovalFor: PolicyRulesSchema.shape.requireApprovalFor,
  tokenBudget: z.number().int().positive(),
  policyVersion: z.number().int().positive(),
  cacheHit: z
    .object({
      result: z.unknown(),
      savedTokens: z.number().int().nonnegative(),
    })
    .nullable()
    .default(null),
});

export type ExecutionContract = z.infer<typeof ExecutionContractSchema>;

export const IngestEventItemSchema = z.object({
  type: EventTypeSchema,
  actor: ActorSchema,
  payload: z.record(z.unknown()).default({}),
  idempotencyKey: z.string().min(8).max(128),
  at: z.string().datetime().optional(),
});

export const IngestEventsBatchSchema = z
  .object({
    events: z.array(IngestEventItemSchema).min(1).max(100),
    expectedLastSeq: z.number().int().nonnegative().optional(),
  })
  .strict();

export const FileChangeItemSchema = z.object({
  promptId: z.string().min(1),
  path: z.string().min(1),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  add: z.number().int().nonnegative(),
  del: z.number().int().nonnegative(),
  preHash: z.string().optional(),
  postHash: z.string().optional(),
  diffRef: z.string().optional(),
});

export const RecordFileChangesSchema = z
  .object({
    changes: z.array(FileChangeItemSchema).max(500),
  })
  .strict();

export const ApprovalRiskSchema = z.enum([
  "migration",
  "dependency_add",
  "git_push",
  "deploy",
  "policy_change",
  "destructive_cmd",
  "other",
]);

export const CreateApprovalSchema = z
  .object({
    taskId: z.string().min(1),
    promptId: z.string().optional(),
    action: z.string().min(1).max(500),
    risk: ApprovalRiskSchema,
    scope: z.string().max(500).default(""),
    expiresInSeconds: z.number().int().positive().max(86400).default(1800),
  })
  .strict();

export const DecideApprovalSchema = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    decidedVia: z.enum(["cli", "web"]).default("web"),
    reason: z.string().max(500).optional(),
  })
  .strict();

export const TaskCommandTypeSchema = z.enum([
  "pause",
  "resume",
  "cancel",
  "switch_model",
]);

export const IssueCommandSchema = z
  .object({
    type: TaskCommandTypeSchema,
    payload: z.record(z.unknown()).default({}),
  })
  .strict();

export const ModelSwitchRequestSchema = z
  .object({
    taskId: z.string().min(1),
    fromModel: z.string().min(1),
    toModel: z.string().min(1),
    reason: z.string().max(500).default(""),
  })
  .strict();

export const UsageIngestSchema = z
  .object({
    taskId: z.string().min(1),
    promptId: z.string().min(1),
    model: z.string().min(1),
    tokens: z.object({
      in: z.number().int().nonnegative(),
      out: z.number().int().nonnegative(),
      cached: z.number().int().nonnegative().default(0),
    }),
    costSource: z.enum(["measured", "estimated", "unavailable"]).default("measured"),
    savedTokens: z
      .object({
        cacheHits: z.number().int().nonnegative().default(0),
        contextPruning: z.number().int().nonnegative().default(0),
        rolloverSummaries: z.number().int().nonnegative().default(0),
      })
      .default({ cacheHits: 0, contextPruning: 0, rolloverSummaries: 0 }),
  })
  .strict();

export const StoreCacheSchema = z
  .object({
    cacheKey: z.string().min(16),
    result: z.string().min(1),
    tokens: z.number().int().nonnegative(),
  })
  .strict();

export const ContinuationPackSchema = z.object({
  taskId: z.string(),
  attempt: z.number().int().positive(),
  createdAt: z.string().datetime(),
  model: z.string(),
  decisions: z.array(z.string()),
  verifiedWork: z.array(z.string()),
  openItems: z.array(z.string()),
  fileHashes: z.record(z.string()),
  summary: z.string(),
});

export type ContinuationPack = z.infer<typeof ContinuationPackSchema>;

export const WorkPackageSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().default(""),
  ownerRole: z.string().default("developer"),
  dependsOn: z.array(z.string()).default([]),
  writeScope: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  status: z.enum(["pending", "in_progress", "verified", "failed"]).default("pending"),
});

export const TaskPlanSchema = z.object({
  summary: z.string().min(1),
  goals: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  openQuestions: z.array(z.string()).default([]),
  workPackages: z.array(WorkPackageSchema).default([]),
  status: z.enum(["draft", "approved", "rejected"]).default("draft"),
  approvedBy: z.string().optional(),
  approvedAt: z.string().optional(),
});

export const SaveTaskPlanSchema = z
  .object({
    summary: z.string().min(1),
    goals: z.array(z.string()).default([]),
    acceptanceCriteria: z.array(z.string()).default([]),
    openQuestions: z.array(z.string()).default([]),
    workPackages: z.array(WorkPackageSchema).default([]),
  })
  .strict();

export const ApproveTaskPlanSchema = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    note: z.string().max(500).optional(),
  })
  .strict();

export type WorkPackage = z.infer<typeof WorkPackageSchema>;
export type TaskPlan = z.infer<typeof TaskPlanSchema>;

/**
 * Plain-language timeline renderer for Section 4 (17): "Show what the AI is doing".
 */
export function formatEventSummary(
  type: EventType,
  payload: Record<string, unknown>
): { text: string; why?: string } {
  const str = (key: string, fallback = "") =>
    typeof payload[key] === "string" ? (payload[key] as string) : fallback;

  switch (type) {
    case "task.created":
      return { text: `Task created: ${str("title", "New task")}` };
    case "plan.created":
      return {
        text: `Plan created (${str("stepsCount", "multiple")} steps)`,
        why: str("why", "Generated from task specification"),
      };
    case "file.read":
      return {
        text: `Reading ${str("path", "file")}`,
        why: str("why", "Selected for task context"),
      };
    case "cmd.proposed":
      return {
        text: `Proposed: ${str("command", "command")}`,
        why: str("why", "Verification or build step"),
      };
    case "approval.requested":
      return {
        text: `Waiting for you: approve ${str("action", "action")} (${str("risk", "risk")})`,
        why: str("why", "Policy requires human approval"),
      };
    case "approval.decided":
      return {
        text: `Approval ${str("decision", "decided")} via ${str("decidedVia", "web")}`,
      };
    case "file.edited":
      return { text: `Edited ${str("path", "file")}` };
    case "test.started":
      return { text: `Running tests: ${str("command", "test suite")}` };
    case "test.finished":
      return {
        text: `Tests finished (${str("passed", "0")} passed, ${str("failed", "0")} failed)`,
      };
    case "verify.result":
      return {
        text: `Verification ${str("status", "completed")}`,
        why: str("summary", "Independent verification gate"),
      };
    case "model.selected":
      return {
        text: `Using model ${str("model", "default")}`,
        why: str("why", "Selected within org policy"),
      };
    case "model.switched":
      return {
        text: `Switched model to ${str("toModel", "new model")}`,
        why: str("reason", "Human-authorised model switch"),
      };
    case "limit.hit":
      return { text: `Model limit reached on ${str("model", "provider")}; task paused` };
    case "context.checkpoint":
      return { text: `Context checkpoint saved at ${str("usagePct", "70")}% window` };
    case "context.rollover":
      return { text: `Rolled over context to continuation pack (attempt ${str("attempt", "2")})` };
    case "cache.hit":
      return { text: `Cache hit — reused verified read-only result` };
    case "prompt.completed":
      return { text: `Prompt completed` };
    case "task.paused":
      return { text: `Task paused` };
    case "task.resumed":
      return { text: `Task resumed` };
    case "task.cancelled":
      return { text: `Task cancelled` };
    case "task.failed":
      return { text: `Task failed: ${str("reason", "unknown error")}` };
  }
}
