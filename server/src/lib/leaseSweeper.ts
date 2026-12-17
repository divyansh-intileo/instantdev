import crypto from "node:crypto";
import { TaskModel, EventModel } from "../db/models.js";
import { computeEventHash } from "./crypto.js";
import type { RedisLike } from "./redis.js";
import { logger } from "../config/logger.js";

/**
 * Periodically checks for running tasks whose runner lease has expired
 * and transitions them to `paused_offline`, emitting a lifecycle event.
 */
export async function sweepExpiredLeases(redis: RedisLike): Promise<number> {
  const now = new Date();
  const expiredTasks = await TaskModel.find({
    status: "running",
    "runner.leaseExpiresAt": { $lt: now },
  }).lean();

  let count = 0;
  for (const t of expiredTasks) {
    const updated = await TaskModel.findOneAndUpdate(
      {
        _id: t._id,
        status: "running",
        "runner.leaseExpiresAt": { $lt: now },
      },
      {
        $set: { status: "paused_offline" },
        $inc: { lastSeq: 1 },
      },
      { new: true }
    );
    if (!updated) continue;

    count += 1;
    const seq = updated.lastSeq;
    const lastEvent = await EventModel.findOne({ orgId: updated.orgId, taskId: updated._id })
      .sort({ seq: -1 })
      .lean();
    const prevHash = lastEvent?.hash ?? "GENESIS";
    const at = new Date();
    const payload = {
      reason: "Runner lease heartbeat expired (15s heartbeat missed)",
      leaseExpiresAt: t.runner?.leaseExpiresAt,
      fence: t.runner?.fence ?? 0,
    };
    const hash = computeEventHash(prevHash, {
      taskId: String(updated._id),
      seq,
      type: "task.paused_offline",
      payload,
      at: at.toISOString(),
    });

    const ev = await EventModel.create({
      orgId: updated.orgId,
      taskId: updated._id,
      seq,
      type: "task.paused_offline",
      actor: { kind: "system", id: "lease-sweeper" },
      payload,
      prevHash,
      hash,
      idempotencyKey: crypto.randomUUID(),
      at,
    });

    await redis.publish(
      `task:${String(updated._id)}`,
      JSON.stringify({
        op: "event",
        channel: `task:${String(updated._id)}`,
        event: {
          id: String(ev._id),
          seq: ev.seq,
          type: ev.type,
          actor: ev.actor,
          payload: ev.payload,
          at: ev.at,
        },
      })
    );
  }
  return count;
}

export function startLeaseSweeper(redis: RedisLike, intervalMs = 15_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    void sweepExpiredLeases(redis).catch((err) => {
      logger.warn({ err }, "Lease sweeper iteration failed");
    });
  }, intervalMs);
  timer.unref();
  return timer;
}
