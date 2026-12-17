import { Router } from "express";
import {
  CreateMemoryProposalSchema,
  DecideMemoryProposalSchema,
  ErrorCode,
} from "@instantdev/shared";
import { MemoryItemModel, ProjectModel } from "../db/models.js";
import { recordAudit } from "../lib/audit.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scoreLexicalMatch(
  item: { title?: string; content?: string; tags?: string[] },
  tokens: string[]
): number {
  if (tokens.length === 0) return 0;
  const title = (item.title ?? "").toLowerCase();
  const content = (item.content ?? "").toLowerCase();
  const tags = (item.tags ?? []).map((t) => t.toLowerCase());
  let score = 0;
  for (const tok of tokens) {
    if (title.includes(tok)) score += 3;
    if (tags.some((t) => t.includes(tok))) score += 2;
    if (content.includes(tok)) score += 1;
  }
  return score;
}

export function createMemoryRouter(): Router {
  const router = Router();

  // Lexical Engineering Memory (L) — semantic/vector retrieval is OFF per P11.7
  router.get("/memory", requireAuth, requirePermission("task:read"), async (req, res, next) => {
    try {
      const now = new Date();
      // Transition expired approved items to stale automatically
      await MemoryItemModel.updateMany(
        { orgId: req.auth!.orgId, status: "approved", expiresAt: { $lte: now } },
        { $set: { status: "stale" } }
      );

      const filter: Record<string, unknown> = { orgId: req.auth!.orgId };
      const status = typeof req.query.status === "string" ? req.query.status : "all";
      if (status !== "all") {
        filter.status = status;
      }
      if (typeof req.query.projectId === "string" && req.query.projectId) {
        filter.$or = [{ scope: "org" }, { projectId: req.query.projectId }];
      }

      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (q) {
        const keywords = q
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => w.length >= 2)
          .slice(0, 8);
        if (keywords.length > 0) {
          const regexes = keywords.map((k) => new RegExp(escapeRegExp(k), "i"));
          filter.$and = [
            {
              $or: [
                { title: { $in: regexes } },
                { content: { $in: regexes } },
                { tags: { $in: regexes } },
              ],
            },
          ];
        }
      }

      const rawItems = await MemoryItemModel.find(filter).sort({ updatedAt: -1 }).limit(100).lean();
      const tokens = q
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 2);

      const items = rawItems
        .map((m) => ({
          id: String(m._id),
          scope: m.scope,
          projectId: m.projectId ? String(m.projectId) : null,
          kind: m.kind,
          title: m.title,
          content: m.content,
          tags: m.tags ?? [],
          status: m.status,
          retrievalMode: "lexical" as const,
          provenance: {
            taskId: m.provenance?.taskId ? String(m.provenance.taskId) : null,
            promptId: m.provenance?.promptId ? String(m.provenance.promptId) : null,
            sourcePath: m.provenance?.sourcePath ?? null,
            proposedBy: m.provenance?.proposedBy ? String(m.provenance.proposedBy) : null,
            note: m.provenance?.note ?? null,
          },
          decisionReason: m.decisionReason ?? null,
          expiresAt: m.expiresAt,
          isStale: m.status === "stale" || new Date(m.expiresAt).getTime() <= now.getTime(),
          approvedAt: m.approvedAt ?? null,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
          lexicalScore: scoreLexicalMatch(
            {
              title: String(m.title ?? ""),
              content: String(m.content ?? ""),
              tags: Array.isArray(m.tags) ? (m.tags as string[]) : [],
            },
            tokens
          ),
        }))
        .sort((a, b) => b.lexicalScore - a.lexicalScore);

      res.json({
        semanticEnabled: false,
        retrievalMode: "lexical",
        items,
      });
    } catch (err) {
      next(err);
    }
  });

  // Human-approved learning proposal intake (P11.12)
  router.post(
    "/memory/proposals",
    requireAuth,
    requirePermission("task:run"),
    validateBody(CreateMemoryProposalSchema),
    async (req, res, next) => {
      try {
        if (req.body.scope === "project") {
          if (!req.body.projectId) {
            throw new AppError(
              400,
              ErrorCode.VALIDATION_ERROR,
              "projectId is required for project-scoped memory proposals"
            );
          }
          const project = await ProjectModel.findOne({
            _id: req.body.projectId,
            orgId: req.auth!.orgId,
          }).lean();
          if (!project) {
            throw new AppError(404, ErrorCode.NOT_FOUND, "Project not found");
          }
        }

        const expiresAt = new Date(Date.now() + req.body.expiresInDays * 86_400_000);
        const item = await MemoryItemModel.create({
          orgId: req.auth!.orgId,
          scope: req.body.scope,
          ...(req.body.projectId ? { projectId: req.body.projectId } : {}),
          kind: req.body.kind,
          title: req.body.title,
          content: req.body.content,
          tags: req.body.tags,
          status: "pending",
          retrievalMode: "lexical",
          provenance: {
            ...(req.body.provenance?.taskId ? { taskId: req.body.provenance.taskId } : {}),
            ...(req.body.provenance?.promptId ? { promptId: req.body.provenance.promptId } : {}),
            ...(req.body.provenance?.sourcePath
              ? { sourcePath: req.body.provenance.sourcePath }
              : {}),
            ...(req.body.provenance?.note ? { note: req.body.provenance.note } : {}),
            proposedBy: req.auth!.userId,
          },
          expiresAt,
        });

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "memory.proposed",
          resource: `memory:${String(item._id)}`,
          outcome: "success",
          ...(req.ip ? { ip: req.ip } : {}),
        });

        res.status(201).json({
          id: String(item._id),
          status: item.status,
          retrievalMode: "lexical",
          expiresAt: item.expiresAt,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // Human approval/rejection of learning proposals (P11.12)
  router.post(
    "/memory/:id/decide",
    requireAuth,
    requirePermission("approval:decide"),
    validateBody(DecideMemoryProposalSchema),
    async (req, res, next) => {
      try {
        const item = await MemoryItemModel.findOne({
          _id: req.params.id,
          orgId: req.auth!.orgId,
        });
        if (!item) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Memory item not found");
        }

        if (req.body.decision === "approve") {
          item.status = "approved";
          item.approvedBy = req.auth!.userId;
          item.approvedAt = new Date();
          if (req.body.editedContent) {
            item.content = req.body.editedContent;
          }
          if (req.body.reason) {
            item.decisionReason = req.body.reason;
          }
        } else {
          item.status = "rejected";
          item.rejectedBy = req.auth!.userId;
          item.rejectedAt = new Date();
          if (req.body.reason) {
            item.decisionReason = req.body.reason;
          }
        }
        await item.save();

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: req.body.decision === "approve" ? "memory.approved" : "memory.rejected",
          resource: `memory:${String(item._id)}`,
          outcome: "success",
          ...(req.ip ? { ip: req.ip } : {}),
        });

        res.json({
          id: String(item._id),
          status: item.status,
          approvedAt: item.approvedAt ?? null,
          rejectedAt: item.rejectedAt ?? null,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // Mark stale or refresh expiry
  router.post(
    "/memory/:id/stale",
    requireAuth,
    requirePermission("approval:decide"),
    async (req, res, next) => {
      try {
        const item = await MemoryItemModel.findOne({
          _id: req.params.id,
          orgId: req.auth!.orgId,
        });
        if (!item) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Memory item not found");
        }
        if (req.body?.refresh) {
          item.status = "approved";
          item.expiresAt = new Date(Date.now() + 90 * 86_400_000);
        } else {
          item.status = "stale";
        }
        await item.save();
        res.json({ id: String(item._id), status: item.status, expiresAt: item.expiresAt });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
