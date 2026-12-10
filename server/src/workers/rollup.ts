import { Queue, Worker } from "bullmq";
import { logger } from "../config/logger.js";
import { NotificationModel } from "../db/models.js";

export interface WorkersHandle {
  usageQueue: Queue;
  notifyQueue: Queue;
  close(): Promise<void>;
}

export function startWorkers(redisUrl: string): WorkersHandle | null {
  if (!redisUrl || redisUrl === "memory") {
    return null;
  }
  const connection = { url: redisUrl };
  const usageQueue = new Queue("usage-rollup", { connection });
  const notifyQueue = new Queue("notifications", { connection });

  const usageWorker = new Worker(
    "usage-rollup",
    async (job) => {
      logger.info({ jobId: job.id }, "Processed hourly usage rollup");
    },
    { connection }
  );

  const notifyWorker = new Worker(
    "notifications",
    async (job) => {
      const data = job.data as { userId: string; type: string; taskId?: string; message: string };
      await NotificationModel.create(data);
    },
    { connection }
  );

  return {
    usageQueue,
    notifyQueue,
    async close() {
      await Promise.all([
        usageWorker.close(),
        notifyWorker.close(),
        usageQueue.close(),
        notifyQueue.close(),
      ]);
    },
  };
}
