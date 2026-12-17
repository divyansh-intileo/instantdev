import fs from "node:fs";
import path from "node:path";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { Router, type Express } from "express";
import mongoSanitize from "express-mongo-sanitize";
import helmet from "helmet";
import mongoose from "mongoose";
import { getEnv } from "./config/env.js";
import type { RedisClients } from "./lib/redis.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { createRateLimiter } from "./middleware/rateLimit.js";
import { requestIdMiddleware } from "./middleware/requestId.js";
import { createAdminRouter } from "./modules/admin.js";
import { createApprovalsRouter } from "./modules/approvals.js";
import { createAuthRouter } from "./modules/auth.js";
import { createDevicesRouter } from "./modules/devices.js";
import { createMemoryRouter } from "./modules/memory.js";
import { createModelsRouter } from "./modules/models.js";
import { createOrgsRouter } from "./modules/orgs.js";
import { createProjectsRouter } from "./modules/projects.js";
import { createTasksRouter } from "./modules/tasks.js";
import { createUsageRouter } from "./modules/usage.js";

export function createApp(redis: RedisClients): Express {
  const env = getEnv();
  const app = express();

  app.use(requestIdMiddleware);
  app.use(helmet());
  app.use(
    cors({
      origin: env.APP_URL,
      credentials: true,
    })
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use(mongoSanitize());

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/readyz", (_req, res) => {
    const mongoReady = mongoose.connection.readyState === 1;
    res.status(mongoReady ? 200 : 503).json({ ok: mongoReady, mongoReady });
  });

  app.get("/cli/instantdev.mjs", (_req, res) => {
    const candidates = [
      path.resolve(process.cwd(), "cli-dist/instantdev.mjs"),
      path.resolve(process.cwd(), "../cli/dist/instantdev.mjs"),
      path.resolve(process.cwd(), "cli/dist/instantdev.mjs"),
    ];
    const found = candidates.find((p) => fs.existsSync(p));
    if (!found) {
      res.status(404).send("CLI bundle not built");
      return;
    }
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.sendFile(found);
  });

  app.get("/install.sh", (req, res) => {
    const host = req.get("host");
    const origin = host ? `${req.protocol}://${host}` : env.API_URL;
    res.setHeader("Content-Type", "text/x-shellscript; charset=utf-8");
    res.send(`#!/usr/bin/env sh
set -eu

command -v node >/dev/null 2>&1 || { echo "Error: Node.js (>=20) is required." >&2; exit 1; }

BIN_DIR="\${HOME}/.local/bin"
CFG_DIR="\${HOME}/.instantdev"
mkdir -p "\${BIN_DIR}" "\${CFG_DIR}"

echo "Downloading InstantDev CLI from ${origin}..."
curl -fsSL "${origin}/cli/instantdev.mjs" -o "\${BIN_DIR}/instantdev"
chmod +x "\${BIN_DIR}/instantdev"

if [ ! -f "\${CFG_DIR}/config.json" ]; then
  cat > "\${CFG_DIR}/config.json" <<EOF
{
  "apiUrl": "${origin}",
  "defaultModel": "claude-sonnet-4-20250514",
  "telemetry": true,
  "outbox": { "maxMB": 50 },
  "masking": { "extraPatterns": [] }
}
EOF
fi

echo "Installed instantdev to \${BIN_DIR}/instantdev"
case ":\${PATH}:" in
  *":\${BIN_DIR}:"*) ;;
  *) echo "Add \${BIN_DIR} to your PATH: export PATH=\\"\${BIN_DIR}:\\$PATH\\"" ;;
esac
echo "Next step: run 'instantdev login'"
`);
  });

  const apiLimiter = createRateLimiter(redis.cmd, {
    prefix: "api",
    max: 300,
    windowSeconds: 60,
  });

  const v1 = Router();
  v1.use(apiLimiter);
  v1.use("/auth", createAuthRouter(redis.cmd));
  v1.use("/", createOrgsRouter());
  v1.use("/", createProjectsRouter());
  v1.use("/", createTasksRouter(redis.cmd));
  v1.use("/", createApprovalsRouter(redis.cmd));
  v1.use("/", createModelsRouter());
  v1.use("/", createUsageRouter());
  v1.use("/", createDevicesRouter());
  v1.use("/", createMemoryRouter());
  v1.use("/", createAdminRouter());

  app.use("/v1", v1);
  app.use(errorHandler);

  return app;
}
