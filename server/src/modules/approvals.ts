import { Router } from "express";
import { CreateApprovalSchema, DecideApprovalSchema, ErrorCode } from "@instantdev/shared";
import { ApprovalModel, TaskModel } from "../db/models.js";
import { recordAudit } from "../lib/audit.js";
import type { RedisLike } from "../lib/redis.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

export function createApprovalsRouter(redis: RedisLike): Router {
  const router = Router();

  router.get("/approvals", requireAuth, requirePermission("task:read"), async (req, res, next) => {
    try {
      const filter: Record<string, unknown> = { orgId: req.auth!.orgId };
      if (typeof req.query.status === "string" && req.query.status) {
        filter.status = req.query.status;
      }
      const approvals = await ApprovalModel.find(filter).sort({ createdAt: -1 }).limit(100).lean();
      res.json({
        approvals: approvals.map((a) => ({
          id: String(a._id),
          taskId: String(a.taskId),
          action: a.action,
          risk: a.risk,
          scope: a.scope,
          status: a.status,
          decidedVia: a.decidedVia,
          expiresAt: a.expiresAt,
          createdAt: a.createdAt,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/approvals",
    requireAuth,
    requirePermission("task:run"),
    validateBody(CreateApprovalSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.body.taskId, orgId: req.auth!.orgId });
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");

        const approval = await ApprovalModel.create({
          orgId: req.auth!.orgId,
          taskId: task._id,
          promptId: req.body.promptId,
          action: req.body.action,
          risk: req.body.risk,
          scope: req.body.scope,
          status: "pending",
          expiresAt: new Date(Date.now() + req.body.expiresInSeconds * 1000),
        });
        task.status = "awaiting_approval";
        await task.save();

        await redis.publish(
          `org:${req.auth!.orgId}:approvals`,
          JSON.stringify({
            op: "event",
            channel: `org:${req.auth!.orgId}:approvals`,
            event: {
              type: "approval.requested",
              approvalId: String(approval._id),
              taskId: String(task._id),
              action: approval.action,
              risk: approval.risk,
            },
          })
        );

        res.status(201).json({
          id: String(approval._id),
          status: approval.status,
          expiresAt: approval.expiresAt,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/approvals/:id/decide",
    requireAuth,
    requirePermission("approval:decide"),
    validateBody(DecideApprovalSchema),
    async (req, res, next) => {
      try {
        const approval = await ApprovalModel.findOne({
          _id: req.params.id,
          orgId: req.auth!.orgId,
        });
        if (!approval) throw new AppError(404, ErrorCode.NOT_FOUND, "Approval not found");
        if (approval.status !== "pending") {
          throw new AppError(409, ErrorCode.CONFLICT, `Approval already ${approval.status}`);
        }
        if (approval.expiresAt < new Date()) {
          approval.status = "expired";
          await approval.save();
          throw new AppError(409, ErrorCode.APPROVAL_REJECTED, "Approval expired (auto-rejected)");
        }

        // First answer wins atomically
        const updated = await ApprovalModel.findOneAndUpdate(
          { _id: approval._id, orgId: req.auth!.orgId, status: "pending" },
          {
            $set: {
              status: req.body.decision,
              decidedBy: req.auth!.userId,
              decidedVia: req.body.decidedVia,
              reason: req.body.reason,
            },
          },
          { new: true }
        );
        if (!updated) {
          throw new AppError(409, ErrorCode.CONFLICT, "Approval already decided");
        }

        await TaskModel.updateOne(
          { _id: updated.taskId, orgId: req.auth!.orgId },
          { $set: { status: req.body.decision === "approved" ? "running" : "blocked" } }
        );

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: `approval.${req.body.decision}`,
          resource: `approval:${updated._id}`,
          outcome: "success",
        });

        await redis.publish(
          `task:${updated.taskId}`,
          JSON.stringify({
            op: "event",
            channel: `task:${updated.taskId}`,
            event: {
              type: "approval.decided",
              approvalId: String(updated._id),
              decision: req.body.decision,
              decidedBy: req.auth!.userId,
              decidedVia: req.body.decidedVia,
            },
          })
        );

        res.json({
          id: String(updated._id),
          status: updated.status,
          decidedVia: updated.decidedVia,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
