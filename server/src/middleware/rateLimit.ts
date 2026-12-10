import type { NextFunction, Request, Response } from "express";
import { ErrorCode } from "@instantdev/shared";
import type { RedisLike } from "../lib/redis.js";
import { AppError } from "./errorHandler.js";

export function createRateLimiter(
  redis: RedisLike,
  opts: { prefix: string; max: number; windowSeconds: number; keyFn?: (req: Request) => string }
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const id = opts.keyFn ? opts.keyFn(req) : req.auth?.userId ?? req.ip ?? "anon";
      const bucket = Math.floor(Date.now() / 1000 / opts.windowSeconds);
      const key = `rl:${opts.prefix}:${id}:${bucket}`;
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, opts.windowSeconds);
      }
      if (count > opts.max) {
        res.setHeader("Retry-After", String(opts.windowSeconds));
        next(new AppError(429, ErrorCode.RATE_LIMITED, "Rate limit exceeded"));
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
