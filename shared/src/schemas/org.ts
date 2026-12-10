import { z } from "zod";
import { RoleSchema } from "../rbac/permissions.js";

export const CreateOrgSchema = z
  .object({
    name: z.string().min(1).max(120),
    slug: z
      .string()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9-]+$/),
  })
  .strict();

export const CreateInviteSchema = z
  .object({
    email: z.string().email(),
    role: RoleSchema,
    teamIds: z.array(z.string()).default([]),
  })
  .strict();

export const CreateTeamSchema = z
  .object({
    name: z.string().min(1).max(120),
    budget: z
      .object({
        tokens: z.number().int().nonnegative().default(1_000_000),
        usd: z.number().nonnegative().default(100),
        period: z.enum(["daily", "weekly", "monthly"]).default("monthly"),
      })
      .optional(),
  })
  .strict();

export const UpdateMembershipRoleSchema = z
  .object({
    role: RoleSchema,
    teamIds: z.array(z.string()).optional(),
  })
  .strict();

export const CreateProjectSchema = z
  .object({
    name: z.string().min(1).max(120),
    teamId: z.string().min(1),
    repo: z
      .object({
        provider: z.enum(["github", "gitlab", "local"]).default("github"),
        remoteId: z.string().min(1),
      })
      .optional(),
  })
  .strict();

export const TaskCategorySchema = z.enum([
  "planning",
  "frontend",
  "backend",
  "bug_fix",
  "security_audit",
  "docs",
  "general",
]);

export type TaskCategory = z.infer<typeof TaskCategorySchema>;

export const TaskRoutingRuleSchema = z
  .object({
    taskType: TaskCategorySchema,
    preferredModel: z.string().min(1),
    allowCache: z.boolean().default(true),
    allowLimitFallback: z.boolean().default(true),
  })
  .strict();

export type TaskRoutingRule = z.infer<typeof TaskRoutingRuleSchema>;

export const PolicyRulesSchema = z
  .object({
    allowedModels: z.array(z.string()).min(1),
    allowedTools: z.array(z.string()).default(["read", "edit", "test"]),
    writePathAllowlist: z.array(z.string()).default(["**/*"]),
    writePathDenylist: z
      .array(z.string())
      .default([".env*", "**/*.pem", "**/*.key", ".git/**"]),
    requireApprovalFor: z
      .array(
        z.enum([
          "migration",
          "dependency_add",
          "git_push",
          "deploy",
          "policy_change",
          "destructive_cmd",
        ])
      )
      .default([
        "migration",
        "dependency_add",
        "git_push",
        "deploy",
        "policy_change",
      ]),
    maxTokensPerPrompt: z.number().int().positive().default(100_000),
    maxCostUsdPerTask: z.number().positive().default(25),
    allowResponseCache: z.boolean().default(true),
    taskRoutingRules: z.array(TaskRoutingRuleSchema).default([]),
  })
  .strict();

export const UpdatePolicySchema = z
  .object({
    scope: z.enum(["org", "team", "project"]).default("org"),
    scopeId: z.string().optional(),
    rules: PolicyRulesSchema,
  })
  .strict();

export type CreateOrgInput = z.infer<typeof CreateOrgSchema>;
export type CreateInviteInput = z.infer<typeof CreateInviteSchema>;
export type CreateTeamInput = z.infer<typeof CreateTeamSchema>;
export type UpdateMembershipRoleInput = z.infer<typeof UpdateMembershipRoleSchema>;
export type CreateProjectInput = z.infer<typeof CreateProjectSchema>;
export type PolicyRules = z.infer<typeof PolicyRulesSchema>;
export type UpdatePolicyInput = z.infer<typeof UpdatePolicySchema>;
