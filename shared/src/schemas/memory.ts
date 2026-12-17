import { z } from "zod";

export const MemoryScopeSchema = z.enum(["org", "project"]);
export const MemoryKindSchema = z.enum(["convention", "architecture", "gotcha", "runbook"]);
export const MemoryStatusSchema = z.enum(["pending", "approved", "rejected", "stale"]);

export const CreateMemoryProposalSchema = z.object({
  scope: MemoryScopeSchema.default("project"),
  projectId: z.string().min(1).optional(),
  kind: MemoryKindSchema.default("convention"),
  title: z.string().min(3).max(160),
  content: z.string().min(5).max(4000),
  tags: z.array(z.string().min(1).max(40)).max(12).default([]),
  provenance: z
    .object({
      taskId: z.string().optional(),
      promptId: z.string().optional(),
      sourcePath: z.string().max(300).optional(),
      note: z.string().max(500).optional(),
    })
    .optional(),
  expiresInDays: z.number().int().min(1).max(365).default(90),
});

export const DecideMemoryProposalSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  reason: z.string().max(500).optional(),
  editedContent: z.string().min(5).max(4000).optional(),
});

export type CreateMemoryProposalInput = z.infer<typeof CreateMemoryProposalSchema>;
export type DecideMemoryProposalInput = z.infer<typeof DecideMemoryProposalSchema>;
