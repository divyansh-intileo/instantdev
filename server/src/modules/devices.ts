import { Router } from "express";
import { ErrorCode } from "@instantdev/shared";
import { DeviceModel, SessionModel } from "../db/models.js";
import { recordAudit } from "../lib/audit.js";
import { requireAuth } from "../middleware/auth.js";
import { AppError } from "../middleware/errorHandler.js";

export function createDevicesRouter(): Router {
  const router = Router();

  router.get("/devices", requireAuth, async (req, res, next) => {
    try {
      const devices = await DeviceModel.find({
        orgId: req.auth!.orgId,
        userId: req.auth!.userId,
      })
        .sort({ lastSeenAt: -1 })
        .lean();
      res.json({
        devices: devices.map((d) => ({
          id: String(d._id),
          name: d.name,
          os: d.os,
          lastSeenAt: d.lastSeenAt,
          revokedAt: d.revokedAt ?? null,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/devices/:id", requireAuth, async (req, res, next) => {
    try {
      const device = await DeviceModel.findOneAndUpdate(
        {
          _id: req.params.id,
          orgId: req.auth!.orgId,
          userId: req.auth!.userId,
        },
        { $set: { revokedAt: new Date() } },
        { new: true }
      );
      if (!device) {
        throw new AppError(404, ErrorCode.NOT_FOUND, "Device not found");
      }

      await SessionModel.updateMany(
        { deviceId: device._id, orgId: req.auth!.orgId },
        { $set: { revokedAt: new Date() } }
      );

      await recordAudit({
        orgId: req.auth!.orgId,
        actor: req.auth!.userId,
        action: "device.revoked",
        resource: `device:${device._id}`,
        outcome: "success",
      });

      res.json({ revoked: true, id: String(device._id) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
