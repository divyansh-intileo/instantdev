import crypto from "node:crypto";
import { Router } from "express";
import {
  ApproveTaskPlanSchema,
  classifyPromptTaskType,
  CreateTaskSchema,
  ErrorCode,
  formatEventSummary,
  IngestEventsBatchSchema,
  IssueCommandSchema,
  RecordFileChangesSchema,
  SaveTaskPlanSchema,
  StoreCacheSchema,
  SubmitPromptSchema,
  type PolicyRules,
} from "@instantdev/shared";
import { getEnv } from "../config/env.js";
import {
  CommandModel,
  EventModel,
  FileChangeModel,
  PolicyModel,
  ProjectModel,
  PromptModel,
  ResponseCacheModel,
  TaskModel,
} from "../db/models.js";
import { computeEventHash } from "../lib/crypto.js";
import type { RedisLike } from "../lib/redis.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

const DEFAULT_POLICY: PolicyRules = {
  allowedModels: [
    "claude-sonnet-4-20250514",
    "antigravity-coding-1",
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "gemini-*",
    "local-*",
  ],
  allowedTools: ["read", "edit", "test"],
  writePathAllowlist: ["**/*"],
  writePathDenylist: [".env*", "**/*.pem", "**/*.key", ".git/**"],
  requireApprovalFor: ["migration", "dependency_add", "git_push", "deploy", "policy_change"],
  maxTokensPerPrompt: 100_000,
  maxCostUsdPerTask: 25,
  allowResponseCache: true,
  taskRoutingRules: [],
};

async function resolvePolicy(orgId: string, projectId: string): Promise<{ rules: PolicyRules; version: number }> {
  const projectPolicy = await PolicyModel.findOne({
    orgId,
    scope: "project",
    scopeId: projectId,
  })
    .sort({ version: -1 })
    .lean();
  if (projectPolicy) {
    return { rules: projectPolicy.rules as PolicyRules, version: projectPolicy.version };
  }
  const orgPolicy = await PolicyModel.findOne({ orgId, scope: "org" })
    .sort({ version: -1 })
    .lean();
  if (orgPolicy) {
    return { rules: orgPolicy.rules as PolicyRules, version: orgPolicy.version };
  }
  return { rules: DEFAULT_POLICY, version: 1 };
}

export function createTasksRouter(redis: RedisLike): Router {
  const router = Router();

  router.post(
    "/tasks",
    requireAuth,
    requirePermission("task:run"),
    validateBody(CreateTaskSchema),
    async (req, res, next) => {
      try {
        const project = await ProjectModel.findOne({
          _id: req.body.projectId,
          orgId: req.auth!.orgId,
        }).lean();
        if (!project) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Project not found");
        }

        const task = await TaskModel.create({
          orgId: req.auth!.orgId,
          projectId: project._id,
          createdBy: req.auth!.userId,
          title: req.body.title,
          spec: req.body.spec,
          status: "running",
          branch: req.body.branch,
          baseCommit: req.body.baseCommit,
          lastSeq: 1,
          ...(req.auth!.deviceId
            ? {
                runner: {
                  deviceId: req.auth!.deviceId,
                  leaseExpiresAt: new Date(Date.now() + 60_000),
                  fence: 1,
                },
              }
            : {}),
        });

        const at = new Date();
        const hash = computeEventHash("GENESIS", {
          taskId: String(task._id),
          seq: 1,
          type: "task.created",
          payload: { title: task.title },
          at: at.toISOString(),
        });
        await EventModel.create({
          orgId: req.auth!.orgId,
          taskId: task._id,
          seq: 1,
          type: "task.created",
          actor: { kind: "user", id: req.auth!.userId },
          payload: { title: task.title },
          prevHash: "GENESIS",
          hash,
          idempotencyKey: crypto.randomUUID(),
          at,
        });

        res.status(201).json({
          id: String(task._id),
          projectId: String(task.projectId),
          title: task.title,
          status: task.status,
          lastSeq: task.lastSeq,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/tasks", requireAuth, requirePermission("task:read"), async (req, res, next) => {
    try {
      const filter: Record<string, unknown> = { orgId: req.auth!.orgId };
      if (typeof req.query.status === "string" && req.query.status) {
        filter.status = req.query.status;
      }
      if (typeof req.query.projectId === "string" && req.query.projectId) {
        filter.projectId = req.query.projectId;
      }
      const tasks = await TaskModel.find(filter).sort({ updatedAt: -1 }).limit(100).lean();
      res.json({
        tasks: tasks.map((t) => ({
          id: String(t._id),
          projectId: String(t.projectId),
          title: t.title,
          status: t.status,
          branch: t.branch,
          lastSeq: t.lastSeq,
          updatedAt: t.updatedAt,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/tasks/:id", requireAuth, requirePermission("task:read"), async (req, res, next) => {
    try {
      const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId }).lean();
      if (!task) {
        throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
      }
      const events = await EventModel.find({ orgId: req.auth!.orgId, taskId: task._id })
        .sort({ seq: 1 })
        .lean();
      const prompts = await PromptModel.find({ orgId: req.auth!.orgId, taskId: task._id })
        .sort({ seq: 1 })
        .lean();

      res.json({
        task: {
          id: String(task._id),
          projectId: String(task.projectId),
          title: task.title,
          status: task.status,
          spec: task.spec,
          plan: task.plan ?? null,
          branch: task.branch,
          baseCommit: task.baseCommit,
          lastSeq: task.lastSeq,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
        },
        events: events.map((e) => ({
          id: String(e._id),
          seq: e.seq,
          type: e.type,
          actor: e.actor,
          payload: e.payload,
          summary: formatEventSummary(e.type as never, (e.payload ?? {}) as Record<string, unknown>),
          at: e.at,
        })),
        prompts: prompts.map((p) => ({
          id: String(p._id),
          seq: p.seq,
          textMasked: p.textMasked,
          secretsMaskedCount: p.secretsMaskedCount,
          modelRef: p.modelRef,
          status: p.status,
          rolledBackAt: p.rolledBackAt ?? null,
          createdAt: p.createdAt,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/tasks/:id/plan",
    requireAuth,
    requirePermission("task:run"),
    validateBody(SaveTaskPlanSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId });
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");

        const plan = {
          ...req.body,
          status: "draft" as const,
        };
        task.plan = plan;
        task.spec = req.body.summary;
        task.lastSeq = (task.lastSeq ?? 0) + 1;
        await task.save();

        const lastEvent = await EventModel.findOne({ orgId: req.auth!.orgId, taskId: task._id })
          .sort({ seq: -1 })
          .lean();
        const prevHash = lastEvent?.hash ?? "GENESIS";
        const at = new Date();
        const hash = computeEventHash(prevHash, {
          taskId: String(task._id),
          seq: task.lastSeq,
          type: "plan.created",
          payload: { stepsCount: String(req.body.workPackages.length) },
          at: at.toISOString(),
        });
        const ev = await EventModel.create({
          orgId: req.auth!.orgId,
          taskId: task._id,
          seq: task.lastSeq,
          type: "plan.created",
          actor: { kind: "agent", id: "planner" },
          payload: { stepsCount: String(req.body.workPackages.length), why: "Generated TaskSpecification & WorkPackages" },
          prevHash,
          hash,
          idempotencyKey: crypto.randomUUID(),
          at,
        });
        await redis.publish(
          `task:${task._id}`,
          JSON.stringify({ op: "event", channel: `task:${task._id}`, event: ev })
        );

        res.status(201).json({ plan });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/plan/approve",
    requireAuth,
    requirePermission("task:control"),
    validateBody(ApproveTaskPlanSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId });
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
        if (!task.plan) throw new AppError(404, ErrorCode.NOT_FOUND, "Task has no plan");

        const nextPlan = {
          ...(task.plan as Record<string, unknown>),
          status: req.body.decision,
          approvedBy: req.auth!.userId,
          approvedAt: new Date().toISOString(),
        };
        task.plan = nextPlan;
        task.status = req.body.decision === "approved" ? "running" : "blocked";
        task.markModified("plan");
        await task.save();

        res.json({ plan: nextPlan, taskStatus: task.status });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/prompts",
    requireAuth,
    requirePermission("task:run"),
    validateBody(SubmitPromptSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOneAndUpdate(
          { _id: req.params.id, orgId: req.auth!.orgId },
          { $inc: { lastPromptSeq: 1 } },
          { new: true }
        );
        if (!task) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
        }

        const { rules, version } = await resolvePolicy(req.auth!.orgId, String(task.projectId));
        const isModelAllowed = (m: string) =>
          rules.allowedModels.includes(m) ||
          rules.allowedModels.includes("*") ||
          (m.startsWith("gemini-") && rules.allowedModels.includes("gemini-*")) ||
          (m.startsWith("local-") && rules.allowedModels.includes("local-*"));

        const filePaths = (req.body.contextManifest ?? []).map((c: { path: string }) => c.path);
        const classification = classifyPromptTaskType(req.body.textMasked, filePaths);
        const matchedRule = (rules.taskRoutingRules ?? []).find(
          (r) => r.taskType === classification.taskType
        );

        let selectedModel =
          req.body.requestedModel ?? rules.allowedModels[0] ?? "claude-sonnet-4-20250514";
        let routingReason = `Using requested/default model within policy v${version}`;
        let ruleAllowsCache = true;

        if (req.body.autoRoute && matchedRule && isModelAllowed(matchedRule.preferredModel)) {
          selectedModel = matchedRule.preferredModel;
          ruleAllowsCache = matchedRule.allowCache;
          const kw = classification.matchedKeywords.join(", ") || "context";
          routingReason = `Task type '${classification.taskType}' (${kw}) matched org routing rule`;
        }

        if (!isModelAllowed(selectedModel)) {
          throw new AppError(
            403,
            ErrorCode.POLICY_DENIED,
            `Model ${selectedModel} is not allowed by policy`
          );
        }

        let cacheHit: { result: unknown; savedTokens: number } | null = null;
        if (rules.allowResponseCache && ruleAllowsCache && !req.body.noCache) {
          const cached = await ResponseCacheModel.findOne({
            orgId: req.auth!.orgId,
            cacheKey: req.body.cacheKey,
            expiresAt: { $gt: new Date() },
          }).lean();
          if (cached) {
            cacheHit = { result: cached.resultRef, savedTokens: cached.tokens };
          }
        }

        const prompt = await PromptModel.create({
          orgId: req.auth!.orgId,
          taskId: task._id,
          userId: req.auth!.userId,
          seq: task.lastPromptSeq,
          textMasked: req.body.textMasked,
          secretsMaskedCount: req.body.secretsMaskedCount,
          promptHash: req.body.promptHash,
          cacheKey: req.body.cacheKey,
          modelRef: selectedModel,
          status: cacheHit ? "completed" : "running",
        });

        res.status(201).json({
          promptId: String(prompt._id),
          taskId: String(task._id),
          seq: prompt.seq,
          allowedModels: rules.allowedModels,
          selectedModel,
          taskType: classification.taskType,
          routingReason,
          allowedTools: rules.allowedTools,
          writePathAllowlist: rules.writePathAllowlist,
          writePathDenylist: rules.writePathDenylist,
          requireApprovalFor: rules.requireApprovalFor,
          tokenBudget: rules.maxTokensPerPrompt,
          policyVersion: version,
          cacheHit,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/events",
    requireAuth,
    requirePermission("task:run"),
    validateBody(IngestEventsBatchSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId });
        if (!task) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
        }

        if (
          req.body.expectedLastSeq !== undefined &&
          req.body.expectedLastSeq !== task.lastSeq
        ) {
          throw new AppError(409, ErrorCode.SEQ_GAP, "Sequence gap detected; replay required", {
            serverLastSeq: task.lastSeq,
          });
        }

        const inserted: unknown[] = [];
        let lastEvent = await EventModel.findOne({ orgId: req.auth!.orgId, taskId: task._id })
          .sort({ seq: -1 })
          .lean();
        let prevHash = lastEvent?.hash ?? "GENESIS";

        for (const item of req.body.events) {
          const dup = await EventModel.findOne({
            orgId: req.auth!.orgId,
            taskId: task._id,
            idempotencyKey: item.idempotencyKey,
          }).lean();
          if (dup) {
            inserted.push(dup);
            continue;
          }

          const updatedTask = await TaskModel.findOneAndUpdate(
            { _id: task._id, orgId: req.auth!.orgId },
            { $inc: { lastSeq: 1 } },
            { new: true }
          );
          const seq = updatedTask!.lastSeq;
          const at = item.at ? new Date(item.at) : new Date();
          const hash = computeEventHash(prevHash, {
            taskId: String(task._id),
            seq,
            type: item.type,
            payload: item.payload,
            at: at.toISOString(),
          });

          const ev = await EventModel.create({
            orgId: req.auth!.orgId,
            taskId: task._id,
            seq,
            type: item.type,
            actor: item.actor,
            payload: item.payload,
            prevHash,
            hash,
            idempotencyKey: item.idempotencyKey,
            at,
          });
          prevHash = hash;

          // Update task status based on lifecycle events
          if (item.type === "limit.hit") {
            await TaskModel.updateOne(
              { _id: task._id, orgId: req.auth!.orgId },
              { $set: { status: "blocked_model_limit" } }
            );
          } else if (item.type === "approval.requested") {
            await TaskModel.updateOne(
              { _id: task._id, orgId: req.auth!.orgId },
              { $set: { status: "awaiting_approval" } }
            );
          } else if (item.type === "verify.result") {
            const st = String((item.payload as { status?: string })?.status ?? "verified");
            if (st === "verified" || st === "failed" || st === "blocked") {
              await TaskModel.updateOne(
                { _id: task._id, orgId: req.auth!.orgId },
                { $set: { status: st } }
              );
            }
          }

          const outbound = {
            op: "event",
            channel: `task:${task._id}`,
            event: {
              id: String(ev._id),
              seq: ev.seq,
              type: ev.type,
              actor: ev.actor,
              payload: ev.payload,
              summary: formatEventSummary(
                ev.type as never,
                (ev.payload ?? {}) as Record<string, unknown>
              ),
              at: ev.at,
            },
          };
          await redis.publish(`task:${task._id}`, JSON.stringify(outbound));
          inserted.push(outbound.event);
        }

        res.status(201).json({ ingested: inserted.length, events: inserted });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/commands",
    requireAuth,
    requirePermission("task:control"),
    validateBody(IssueCommandSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId });
        if (!task) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
        }
        const cmd = await CommandModel.create({
          orgId: req.auth!.orgId,
          taskId: task._id,
          type: req.body.type,
          payload: req.body.payload,
          issuedBy: req.auth!.userId,
        });

        if (req.body.type === "pause") task.status = "paused";
        if (req.body.type === "resume") task.status = "running";
        if (req.body.type === "cancel") task.status = "cancelled";
        await task.save();

        if (task.runner?.deviceId) {
          await redis.publish(
            `runner:${task.runner.deviceId}`,
            JSON.stringify({
              op: "command",
              channel: `runner:${task.runner.deviceId}`,
              command: {
                id: String(cmd._id),
                taskId: String(task._id),
                type: cmd.type,
                payload: cmd.payload,
                issuedBy: req.auth!.userId,
              },
            })
          );
        }

        res.status(201).json({ id: String(cmd._id), type: cmd.type, status: task.status });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/changes",
    requireAuth,
    requirePermission("task:run"),
    validateBody(RecordFileChangesSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId }).lean();
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");

        const docs = await FileChangeModel.insertMany(
          req.body.changes.map((c: Record<string, unknown>) => ({
            ...c,
            orgId: req.auth!.orgId,
            taskId: task._id,
          }))
        );
        res.status(201).json({ recorded: docs.length });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    "/tasks/:id/changes",
    requireAuth,
    requirePermission("task:read"),
    async (req, res, next) => {
      try {
        const changes = await FileChangeModel.find({
          orgId: req.auth!.orgId,
          taskId: req.params.id,
        }).lean();

        if (req.query.groupBy === "prompt") {
          const prompts = await PromptModel.find({
            orgId: req.auth!.orgId,
            taskId: req.params.id,
          })
            .sort({ seq: 1 })
            .lean();
          const grouped = prompts.map((p) => ({
            promptId: String(p._id),
            seq: p.seq,
            textMasked: p.textMasked,
            rolledBackAt: p.rolledBackAt ?? null,
            files: changes
              .filter((c) => String(c.promptId) === String(p._id))
              .map((c) => ({
                path: c.path,
                status: c.status,
                add: c.add,
                del: c.del,
                diffRef: c.diffRef ?? null,
              })),
          }));
          res.json({ byPrompt: grouped });
          return;
        }

        res.json({
          changes: changes.map((c) => ({
            promptId: String(c.promptId),
            path: c.path,
            status: c.status,
            add: c.add,
            del: c.del,
          })),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/cache",
    requireAuth,
    requirePermission("task:run"),
    validateBody(StoreCacheSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.params.id, orgId: req.auth!.orgId }).lean();
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");

        const env = getEnv();
        const expiresAt = new Date(Date.now() + env.CACHE_TTL_HOURS * 3600 * 1000);
        await ResponseCacheModel.updateOne(
          { orgId: req.auth!.orgId, cacheKey: req.body.cacheKey },
          {
            $set: {
              resultRef: req.body.result,
              tokens: req.body.tokens,
              expiresAt,
            },
          },
          { upsert: true }
        );
        res.status(201).json({ cached: true, expiresAt });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/tasks/:id/prompts/:pid/rollback",
    requireAuth,
    requirePermission("task:control"),
    async (req, res, next) => {
      try {
        const prompt = await PromptModel.findOne({
          _id: req.params.pid,
          taskId: req.params.id,
          orgId: req.auth!.orgId,
        });
        if (!prompt) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Prompt not found");
        }

        const force = Boolean((req.body as { force?: boolean } | undefined)?.force);
        if (!force) {
          const ownChanges = await FileChangeModel.find({
            orgId: req.auth!.orgId,
            taskId: req.params.id,
            promptId: prompt._id,
          }).lean();
          const ownPaths = ownChanges.map((c) => c.path);

          if (ownPaths.length > 0) {
            const laterPrompts = await PromptModel.find({
              orgId: req.auth!.orgId,
              taskId: req.params.id,
              seq: { $gt: prompt.seq },
              rolledBackAt: { $exists: false },
            }).lean();
            const laterIds = laterPrompts.map((p) => p._id);

            if (laterIds.length > 0) {
              const conflicts = await FileChangeModel.find({
                orgId: req.auth!.orgId,
                taskId: req.params.id,
                promptId: { $in: laterIds },
                path: { $in: ownPaths },
              }).lean();
              if (conflicts.length > 0) {
                const conflictingFiles = Array.from(new Set(conflicts.map((c) => c.path)));
                throw new AppError(
                  409,
                  ErrorCode.CONFLICT,
                  `Later prompts modified ${conflictingFiles.join(", ")}. Confirm force rollback to proceed.`,
                  { conflictingFiles }
                );
              }
            }
          }
        }

        prompt.rolledBackAt = new Date();
        prompt.status = "rolled_back";
        await prompt.save();
        res.json({ rolledBack: true, promptId: String(prompt._id) });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
