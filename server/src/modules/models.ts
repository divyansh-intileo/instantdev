import { Router } from "express";
import { ErrorCode, ModelSwitchRequestSchema } from "@instantdev/shared";
import { ModelResourceModel, TaskModel } from "../db/models.js";
import { recordAudit } from "../lib/audit.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

export function createModelsRouter(): Router {
  const router = Router();

  router.get("/models", requireAuth, async (_req, res, next) => {
    try {
      const models = await ModelResourceModel.find({}).lean();
      res.json({
        models: models.map((m) => ({
          id: String(m._id),
          provider: m.provider,
          model: m.model,
          limits: m.limits,
          declaredPricing: m.declaredPricing,
          health: m.health,
          approved: m.approved,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/models/switch-request",
    requireAuth,
    requirePermission("model:switch"),
    validateBody(ModelSwitchRequestSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.body.taskId, orgId: req.auth!.orgId }).lean();
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
        res.json({
          status: "authorisation_required",
          taskId: String(task._id),
          fromModel: req.body.fromModel,
          toModel: req.body.toModel,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/models/switch-authorise",
    requireAuth,
    requirePermission("model:authorise"),
    validateBody(ModelSwitchRequestSchema),
    async (req, res, next) => {
      try {
        const task = await TaskModel.findOne({ _id: req.body.taskId, orgId: req.auth!.orgId });
        if (!task) throw new AppError(404, ErrorCode.NOT_FOUND, "Task not found");
        task.status = "running";
        await task.save();

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "model.switch_authorised",
          resource: `task:${task._id}`,
          outcome: "success",
        });

        res.json({
          authorised: true,
          taskId: String(task._id),
          toModel: req.body.toModel,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
