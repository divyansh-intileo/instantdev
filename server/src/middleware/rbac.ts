import type { NextFunction, Request, Response } from "express";
import { can, ErrorCode, type Permission } from "@instantdev/shared";
import { AppError } from "./errorHandler.js";

export function requirePermission(permission: Permission) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const auth = req.auth;
    if (!auth) {
      next(new AppError(401, ErrorCode.AUTH_REQUIRED, "Authentication required"));
      return;
    }
    if (!can(auth.role, permission) || !auth.scopes.includes(permission)) {
      next(
        new AppError(
          403,
          ErrorCode.RBAC_FORBIDDEN,
          `Missing permission: ${permission}`
        )
      );
      return;
    }
    next();
  };
}
