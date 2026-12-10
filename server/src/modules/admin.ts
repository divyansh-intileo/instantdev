import { Router } from "express";
import { UpdatePolicySchema } from "@instantdev/shared";
import { AuditLogModel, PolicyModel } from "../db/models.js";
import { recordAudit } from "../lib/audit.js";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

export function createAdminRouter(): Router {
  const router = Router();

  router.get("/audit", requireAuth, requirePermission("audit:read"), async (req, res, next) => {
    try {
      const logs = await AuditLogModel.find({ orgId: req.auth!.orgId })
        .sort({ at: -1 })
        .limit(200)
        .lean();
      res.json({ logs });
    } catch (err) {
      next(err);
    }
  });

  router.get("/audit/export", requireAuth, requirePermission("audit:export"), async (req, res, next) => {
    try {
      const logs = await AuditLogModel.find({ orgId: req.auth!.orgId })
        .sort({ at: 1 })
        .lean();
      res.setHeader("Content-Type", "application/x-ndjson");
      res.send(logs.map((l) => JSON.stringify(l)).join("\n"));
    } catch (err) {
      next(err);
    }
  });

  router.get("/policies", requireAuth, async (req, res, next) => {
    try {
      const policies = await PolicyModel.find({ orgId: req.auth!.orgId })
        .sort({ version: -1 })
        .lean();
      res.json({ policies });
    } catch (err) {
      next(err);
    }
  });

  router.put(
    "/policies",
    requireAuth,
    requirePermission("policy:write"),
    validateBody(UpdatePolicySchema),
    async (req, res, next) => {
      try {
        const latest = await PolicyModel.findOne({
          orgId: req.auth!.orgId,
          scope: req.body.scope,
          ...(req.body.scopeId ? { scopeId: req.body.scopeId } : {}),
        })
          .sort({ version: -1 })
          .lean();

        const policy = await PolicyModel.create({
          orgId: req.auth!.orgId,
          scope: req.body.scope,
          ...(req.body.scopeId ? { scopeId: req.body.scopeId } : {}),
          rules: req.body.rules,
          version: (latest?.version ?? 0) + 1,
        });

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "policy.updated",
          resource: `policy:${policy._id}`,
          outcome: "success",
        });

        res.json({ id: String(policy._id), version: policy.version, rules: policy.rules });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
