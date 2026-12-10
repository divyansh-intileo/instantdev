import type { NextFunction, Request, Response } from "express";
import type { ZodSchema } from "zod";
import { ErrorCode } from "@instantdev/shared";
import { AppError } from "./errorHandler.js";

export function validateBody<T>(schema: ZodSchema<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      next(
        new AppError(400, ErrorCode.VALIDATION_ERROR, "Request validation failed", {
          issues: parsed.error.issues,
        })
      );
      return;
    }
    req.body = parsed.data;
    next();
  };
}
