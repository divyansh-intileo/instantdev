import http from "node:http";
import mongoose from "mongoose";
import { getEnv } from "./config/env.js";
import { logger } from "./config/logger.js";
import { seedDefaultModels } from "./db/models.js";
import { createRedisClients } from "./lib/redis.js";
import { startLeaseSweeper } from "./lib/leaseSweeper.js";
import { startWorkers } from "./workers/rollup.js";
import { WsGateway } from "./ws/gateway.js";
import { createApp } from "./app.js";

async function main() {
  const env = getEnv();
  await mongoose.connect(env.MONGO_URI);
  await seedDefaultModels();

  const redis = createRedisClients(env.REDIS_URL);
  const app = createApp(redis);
  const server = http.createServer(app);
  const wsGateway = new WsGateway(server, redis);
  const workers = startWorkers(env.REDIS_URL);
  const leaseSweeper = startLeaseSweeper(redis.cmd, 15_000);

  server.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, "InstantDev server listening");
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down gracefully");
    clearInterval(leaseSweeper);
    server.close();
    await wsGateway.close();
    if (workers) await workers.close();
    await redis.cmd.quit();
    await redis.sub.quit();
    await mongoose.disconnect();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

if (process.env.NODE_ENV !== "test") {
  main().catch((err) => {
    logger.error({ err }, "Fatal server startup error");
    process.exit(1);
  });
}
