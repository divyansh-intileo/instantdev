import { Router } from "express";
import { CreateProjectSchema, ErrorCode, UpdatePolicySchema } from "@instantdev/shared";
import { PolicyModel, ProjectModel } from "../db/models.js";
import { recordAudit } from "../lib/audit.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

export function createProjectsRouter(): Router {
  const router = Router();

  router.get("/projects", requireAuth, async (req, res, next) => {
    try {
      const projects = await ProjectModel.find({ orgId: req.auth!.orgId }).lean();
      res.json({
        projects: projects.map((p) => ({
          id: String(p._id),
          name: p.name,
          teamId: String(p.teamId),
          repo: p.repo,
          policyId: p.policyId ? String(p.policyId) : null,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/projects",
    requireAuth,
    requirePermission("project:create"),
    validateBody(CreateProjectSchema),
    async (req, res, next) => {
      try {
        const project = await ProjectModel.create({
          orgId: req.auth!.orgId,
          teamId: req.body.teamId,
          name: req.body.name,
          ...(req.body.repo ? { repo: req.body.repo } : {}),
        });
        res.status(201).json({
          id: String(project._id),
          name: project.name,
          teamId: String(project.teamId),
          repo: project.repo,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/projects/:id", requireAuth, async (req, res, next) => {
    try {
      const project = await ProjectModel.findOne({
        _id: req.params.id,
        orgId: req.auth!.orgId,
      }).lean();
      if (!project) {
        throw new AppError(404, ErrorCode.NOT_FOUND, "Project not found");
      }
      res.json({
        id: String(project._id),
        name: project.name,
        teamId: String(project.teamId),
        repo: project.repo,
        policyId: project.policyId ? String(project.policyId) : null,
      });
    } catch (err) {
      next(err);
    }
  });

  router.put(
    "/projects/:id/policy",
    requireAuth,
    requirePermission("project:manage_policy"),
    validateBody(UpdatePolicySchema),
    async (req, res, next) => {
      try {
        const project = await ProjectModel.findOne({
          _id: req.params.id,
          orgId: req.auth!.orgId,
        });
        if (!project) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Project not found");
        }
        const latest = await PolicyModel.findOne({
          orgId: req.auth!.orgId,
          scope: "project",
          scopeId: String(project._id),
        })
          .sort({ version: -1 })
          .lean();

        const policy = await PolicyModel.create({
          orgId: req.auth!.orgId,
          scope: "project",
          scopeId: String(project._id),
          rules: req.body.rules,
          version: (latest?.version ?? 0) + 1,
        });
        project.policyId = policy._id;
        await project.save();

        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "project.policy_updated",
          resource: `project:${project._id}`,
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
