import { Router } from "express";
import {
  CreateInviteSchema,
  CreateOrgSchema,
  CreateTeamSchema,
  ErrorCode,
  UpdateMembershipRoleSchema,
} from "@instantdev/shared";
import {
  InviteModel,
  MembershipModel,
  OrgModel,
  TeamModel,
  UserModel,
} from "../db/models.js";
import { randomTokenHex, sha256Hex } from "../lib/crypto.js";
import { recordAudit } from "../lib/audit.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";
import { requirePermission } from "../middleware/rbac.js";
import { validateBody } from "../middleware/validate.js";

export function createOrgsRouter(): Router {
  const router = Router();

  router.get("/orgs", requireAuth, async (req, res, next) => {
    try {
      const memberships = await MembershipModel.find({ userId: req.auth!.userId }).lean();
      const orgIds = memberships.map((m) => m.orgId);
      const orgs = await OrgModel.find({ _id: { $in: orgIds } }).lean();
      res.json({
        orgs: orgs.map((o) => ({ id: String(o._id), name: o.name, slug: o.slug, plan: o.plan })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/orgs", requireAuth, validateBody(CreateOrgSchema), async (req, res, next) => {
    try {
      const existing = await OrgModel.findOne({ slug: req.body.slug }).lean();
      if (existing) {
        throw new AppError(409, ErrorCode.CONFLICT, "Org slug already exists");
      }
      const org = await OrgModel.create({ name: req.body.name, slug: req.body.slug });
      await MembershipModel.create({
        orgId: org._id,
        userId: req.auth!.userId,
        role: "owner",
        teamIds: [],
      });
      res.status(201).json({ id: String(org._id), name: org.name, slug: org.slug });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/orgs/:id/invites",
    requireAuth,
    requirePermission("team:manage_members"),
    validateBody(CreateInviteSchema),
    async (req, res, next) => {
      try {
        if (req.params.id !== req.auth!.orgId) {
          throw new AppError(403, ErrorCode.TENANT_MISMATCH, "Cross-tenant invite forbidden");
        }
        const token = randomTokenHex(24);
        const invite = await InviteModel.create({
          orgId: req.auth!.orgId,
          email: req.body.email.toLowerCase(),
          role: req.body.role,
          teamIds: req.body.teamIds,
          tokenHash: sha256Hex(token),
          expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
        });
        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "org.invite_created",
          resource: `invite:${invite._id}`,
          outcome: "success",
        });
        res.status(201).json({
          id: String(invite._id),
          email: invite.email,
          role: invite.role,
          token,
          expiresAt: invite.expiresAt,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post("/invites/:token/accept", requireAuth, async (req, res, next) => {
    try {
      const tokenHash = sha256Hex(String(req.params.token ?? ""));
      const invite = await InviteModel.findOne(
        { tokenHash, acceptedAt: { $exists: false } },
        null,
        { skipTenantCheck: true }
      );
      if (!invite || invite.expiresAt < new Date()) {
        throw new AppError(404, ErrorCode.NOT_FOUND, "Invite not found or expired");
      }
      const user = await UserModel.findById(req.auth!.userId).lean();
      if (!user || user.email.toLowerCase() !== invite.email.toLowerCase()) {
        throw new AppError(403, ErrorCode.RBAC_FORBIDDEN, "Invite email does not match user");
      }
      await MembershipModel.updateOne(
        { orgId: invite.orgId, userId: req.auth!.userId },
        { $set: { role: invite.role, teamIds: invite.teamIds } },
        { upsert: true }
      );
      invite.acceptedAt = new Date();
      await invite.save();
      res.json({ accepted: true, orgId: String(invite.orgId), role: invite.role });
    } catch (err) {
      next(err);
    }
  });

  router.get("/teams", requireAuth, async (req, res, next) => {
    try {
      const teams = await TeamModel.find({ orgId: req.auth!.orgId }).lean();
      res.json({
        teams: teams.map((t) => ({
          id: String(t._id),
          name: t.name,
          budget: t.budget,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/teams",
    requireAuth,
    requirePermission("team:manage_members"),
    validateBody(CreateTeamSchema),
    async (req, res, next) => {
      try {
        const team = await TeamModel.create({
          orgId: req.auth!.orgId,
          name: req.body.name,
          ...(req.body.budget ? { budget: req.body.budget } : {}),
        });
        res.status(201).json({ id: String(team._id), name: team.name, budget: team.budget });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get("/memberships", requireAuth, async (req, res, next) => {
    try {
      const memberships = await MembershipModel.find({ orgId: req.auth!.orgId })
        .populate("userId", "email name")
        .lean();
      res.json({
        memberships: memberships.map((m) => ({
          id: String(m._id),
          userId: String((m.userId as { _id?: unknown })?._id ?? m.userId),
          email: (m.userId as { email?: string })?.email,
          name: (m.userId as { name?: string })?.name,
          role: m.role,
          teamIds: m.teamIds.map(String),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch(
    "/memberships/:id",
    requireAuth,
    requirePermission("team:manage_members"),
    validateBody(UpdateMembershipRoleSchema),
    async (req, res, next) => {
      try {
        const updated = await MembershipModel.findOneAndUpdate(
          { _id: req.params.id, orgId: req.auth!.orgId },
          {
            $set: {
              role: req.body.role,
              ...(req.body.teamIds ? { teamIds: req.body.teamIds } : {}),
            },
          },
          { new: true }
        );
        if (!updated) {
          throw new AppError(404, ErrorCode.NOT_FOUND, "Membership not found");
        }
        await recordAudit({
          orgId: req.auth!.orgId,
          actor: req.auth!.userId,
          action: "membership.role_updated",
          resource: `membership:${updated._id}`,
          outcome: "success",
        });
        res.json({ id: String(updated._id), role: updated.role });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
