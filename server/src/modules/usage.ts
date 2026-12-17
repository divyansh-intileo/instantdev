import { Router } from "express";
import { UsageIngestSchema } from "@instantdev/shared";
import { EventModel, ModelResourceModel, ProjectModel, TaskModel, TeamModel, UsageRecordModel } from "../db/models.js";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

export function createUsageRouter(): Router {
  const router = Router();

  router.post(
    "/usage",
    requireAuth,
    requirePermission("task:run"),
    validateBody(UsageIngestSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.body.taskId, orgId: req.auth!.orgId }).lean();
        const project = task
          ? await ProjectModel.findOne({ _id: task.projectId, orgId: req.auth!.orgId }).lean()
          : null;
        const modelRes = await ModelResourceModel.findOne({ model: req.body.model }).lean();

        let costUsd = 0;
        if (modelRes?.declaredPricing) {
          costUsd =
            (req.body.tokens.in / 1_000_000) * modelRes.declaredPricing.inPerMillionUsd +
            (req.body.tokens.out / 1_000_000) * modelRes.declaredPricing.outPerMillionUsd +
            (req.body.tokens.cached / 1_000_000) * (modelRes.declaredPricing.cachedPerMillionUsd ?? 0);
        }

        const record = await UsageRecordModel.create({
          orgId: req.auth!.orgId,
          teamId: project?.teamId,
          userId: req.auth!.userId,
          taskId: req.body.taskId,
          promptId: req.body.promptId,
          model: req.body.model,
          tokens: req.body.tokens,
          costUsd,
          costSource: modelRes ? req.body.costSource : "unavailable",
          savedTokens: req.body.savedTokens,
        });

        res.status(201).json({ id: String(record._id), costUsd, costSource: record.costSource });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/usage", requireAuth, requirePermission("usage:read_own"), async (req, res, next) => {
    try {
      const filter: Record<string, unknown> = { orgId: req.auth!.orgId };
      if (!req.auth!.scopes.includes("usage:read_all")) {
        filter.userId = req.auth!.userId;
      }
      const records = await UsageRecordModel.find(filter).sort({ at: -1 }).limit(200).lean();

      const totals = records.reduce(
        (acc, r) => {
          acc.tokensIn += r.tokens?.in ?? 0;
          acc.tokensOut += r.tokens?.out ?? 0;
          acc.tokensCached += r.tokens?.cached ?? 0;
          acc.costUsd += r.costUsd ?? 0;
          acc.savedCacheHits += r.savedTokens?.cacheHits ?? 0;
          acc.savedContextPruning += r.savedTokens?.contextPruning ?? 0;
          acc.savedRollover += r.savedTokens?.rolloverSummaries ?? 0;
          return acc;
        },
        {
          tokensIn: 0,
          tokensOut: 0,
          tokensCached: 0,
          costUsd: 0,
          savedCacheHits: 0,
          savedContextPruning: 0,
          savedRollover: 0,
        }
      );

      const verifyEvents = await EventModel.find({
        orgId: req.auth!.orgId,
        type: "verify.result",
      })
        .sort({ seq: 1 })
        .lean();

      const firstVerifyByTask = new Map<string, boolean>();
      const anyPassedByTask = new Set<string>();
      for (const ev of verifyEvents) {
        const tid = String(ev.taskId);
        const passed = Boolean((ev.payload as Record<string, unknown>)?.passed);
        if (!firstVerifyByTask.has(tid)) {
          firstVerifyByTask.set(tid, passed);
        }
        if (passed) {
          anyPassedByTask.add(tid);
        }
      }

      const tasksWithVerifyCount = firstVerifyByTask.size;
      const verifiedTasksCount = anyPassedByTask.size;
      const firstPassVerifiedCount = Array.from(firstVerifyByTask.values()).filter(Boolean).length;
      const firstPassVerificationPct =
        tasksWithVerifyCount > 0
          ? Math.round((firstPassVerifiedCount / tasksWithVerifyCount) * 100)
          : null;

      let costPerVerifiedTaskUsd: number | null = null;
      if (verifiedTasksCount > 0) {
        const verifiedTaskIds = Array.from(anyPassedByTask);
        const verifiedCostAgg = await UsageRecordModel.aggregate<{ totalUsd: number }>([
          {
            $match: {
              orgId: req.auth!.orgId,
              taskId: { $in: verifiedTaskIds.map((id) => new TaskModel({ _id: id })._id) },
            },
          },
          { $group: { _id: null, totalUsd: { $sum: "$costUsd" } } },
        ]);
        const verifiedTotalUsd = verifiedCostAgg[0]?.totalUsd ?? 0;
        costPerVerifiedTaskUsd = verifiedTotalUsd / verifiedTasksCount;
      }

      res.json({
        totals,
        kpis: {
          verifiedTasksCount,
          tasksWithVerifyCount,
          firstPassVerificationPct,
          costPerVerifiedTaskUsd,
        },
        recordsCount: records.length,
        records,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/usage/tasks/:id", requireAuth, requirePermission("usage:read_own"), async (req, res, next) => {
    try {
      const records = await UsageRecordModel.find({
        orgId: req.auth!.orgId,
        taskId: req.params.id,
      }).lean();
      const costUsd = records.reduce((s, r) => s + (r.costUsd ?? 0), 0);
      const tokensIn = records.reduce((s, r) => s + (r.tokens?.in ?? 0), 0);
      const tokensOut = records.reduce((s, r) => s + (r.tokens?.out ?? 0), 0);
      const savedTokens = records.reduce(
        (s, r) =>
          s +
          (r.savedTokens?.cacheHits ?? 0) +
          (r.savedTokens?.contextPruning ?? 0) +
          (r.savedTokens?.rolloverSummaries ?? 0),
        0
      );
      res.json({ taskId: req.params.id, costUsd, tokensIn, tokensOut, savedTokens, records });
    } catch (err) {
      next(err);
    }
  });

  router.get("/budgets", requireAuth, requirePermission("usage:read_own"), async (req, res, next) => {
    try {
      const teams = await TeamModel.find({ orgId: req.auth!.orgId }).lean();
      const now = new Date();
      const budgets = await Promise.all(
        teams.map(async (t) => {
          const period = t.budget?.period ?? "monthly";
          const periodStart =
            period === "daily"
              ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
              : period === "weekly"
                ? new Date(now.getTime() - 7 * 86_400_000)
                : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

          const agg = await UsageRecordModel.aggregate<{ totalUsd: number; totalTokens: number }>([
            {
              $match: {
                orgId: t.orgId,
                teamId: t._id,
                at: { $gte: periodStart },
              },
            },
            {
              $group: {
                _id: null,
                totalUsd: { $sum: "$costUsd" },
                totalTokens: { $sum: { $add: ["$tokens.in", "$tokens.out"] } },
              },
            },
          ]);
          return {
            teamId: String(t._id),
            teamName: t.name,
            budget: t.budget,
            spentUsd: agg[0]?.totalUsd ?? 0,
            spentTokens: agg[0]?.totalTokens ?? 0,
          };
        })
      );
      res.json({ budgets });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
