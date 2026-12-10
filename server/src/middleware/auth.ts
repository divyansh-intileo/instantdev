import type { NextFunction, Request, Response } from "express";
import { ErrorCode, type Role } from "@instantdev/shared";
import { getEnv } from "../config/env.js";
import { verifyAccessJwt } from "../lib/crypto.js";
import { DeviceModel } from "../db/models.js";
import { AppError } from "./errorHandler.js";

export interface AuthContext {
  userId: string;
  orgId: string;
  role: Role;
  scopes: string[];
  deviceId?: string;
  kind: "web" | "cli";
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.header("authorization");
    let token: string | undefined;
    let fromCookie = false;

    if (authHeader?.startsWith("Bearer ")) {
      token = authHeader.slice(7).trim();
    } else if (typeof req.cookies?.at === "string") {
      token = req.cookies.at;
      fromCookie = true;
    }

    if (!token) {
      next(new AppError(401, ErrorCode.AUTH_REQUIRED, "Authentication required"));
      return;
    }

    if (fromCookie && MUTATING_METHODS.has(req.method)) {
      const csrfCookie = req.cookies?.csrf;
      const csrfHeader = req.header("x-csrf");
      if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
        next(new AppError(403, ErrorCode.AUTH_CSRF_INVALID, "Invalid CSRF token"));
        return;
      }
    }

    const env = getEnv();
    const payload = await verifyAccessJwt(token, env.JWT_KID);

    if (payload.deviceId) {
      const device = await DeviceModel.findOne({
        _id: payload.deviceId,
        orgId: payload.orgId,
      }).lean();
      if (!device || device.revokedAt) {
        next(new AppError(401, ErrorCode.AUTH_DEVICE_REVOKED, "Device revoked. Run instantdev login"));
        return;
      }
    }

    req.auth = {
      userId: payload.sub,
      orgId: payload.orgId,
      role: payload.role,
      scopes: payload.scopes,
      ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
      kind: payload.kind,
    };
    next();
  } catch {
    next(new AppError(401, ErrorCode.AUTH_TOKEN_EXPIRED, "Invalid or expired access token"));
  }
}
