import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { apiRequest } from "./api.js";
import { getInstantDevHome } from "./auth.js";
import { readOutbox, replayOutbox } from "./outbox.js";

const HEARTBEAT_INTERVAL_MS = 15_000;

function pidFilePath(): string {
  return path.join(getInstantDevHome(), "daemon.pid");
}

function logFilePath(): string {
  return path.join(getInstantDevHome(), "daemon.log");
}

function leasesFilePath(): string {
  return path.join(getInstantDevHome(), "leases.json");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readActiveLeases(): Promise<Record<string, { fence: number }>> {
  try {
    const raw = await fs.readFile(leasesFilePath(), "utf8");
    return JSON.parse(raw) as Record<string, { fence: number }>;
  } catch {
    return {};
  }
}

async function writeActiveLeases(leases: Record<string, { fence: number }>): Promise<void> {
  const file = leasesFilePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(leases, null, 2), "utf8");
}

export async function registerDaemonLease(taskId: string, fence: number): Promise<void> {
  const leases = await readActiveLeases();
  leases[taskId] = { fence };
  await writeActiveLeases(leases);
}

export async function unregisterDaemonLease(taskId: string): Promise<void> {
  const leases = await readActiveLeases();
  if (taskId in leases) {
    delete leases[taskId];
    await writeActiveLeases(leases);
  }
}

export async function getDaemonStatus(): Promise<{
  running: boolean;
  pid: number | null;
  outboxCount: number;
  logFile: string;
}> {
  const outbox = await readOutbox();
  let pid: number | null = null;
  let running = false;

  try {
    const raw = await fs.readFile(pidFilePath(), "utf8");
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0 && isProcessAlive(parsed)) {
      pid = parsed;
      running = true;
    } else {
      await fs.rm(pidFilePath(), { force: true });
    }
  } catch {
    running = false;
  }

  return {
    running,
    pid,
    outboxCount: outbox.length,
    logFile: logFilePath(),
  };
}

export async function startDaemon(options?: { foreground?: boolean }): Promise<{
  started: boolean;
  alreadyRunning: boolean;
  pid: number;
  logFile: string;
}> {
  const status = await getDaemonStatus();
  if (status.running && status.pid) {
    return {
      started: false,
      alreadyRunning: true,
      pid: status.pid,
      logFile: status.logFile,
    };
  }

  if (options?.foreground) {
    await runDaemonLoop();
    return {
      started: true,
      alreadyRunning: false,
      pid: process.pid,
      logFile: status.logFile,
    };
  }

  const home = getInstantDevHome();
  await fs.mkdir(home, { recursive: true });
  const logFile = logFilePath();
  const outFd = fsSync.openSync(logFile, "a");
  const entryScript = process.argv[1];
  if (!entryScript) {
    throw new Error("Unable to locate instantdev CLI entrypoint for background daemon");
  }

  const child = spawn(process.execPath, [entryScript, "daemon", "run"], {
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: process.env,
  });
  child.unref();
  fsSync.closeSync(outFd);

  if (!child.pid) {
    throw new Error("Failed to spawn InstantDev daemon process");
  }

  await fs.writeFile(pidFilePath(), String(child.pid), "utf8");
  return {
    started: true,
    alreadyRunning: false,
    pid: child.pid,
    logFile,
  };
}

export async function stopDaemon(): Promise<{ stopped: boolean; pid: number | null }> {
  const status = await getDaemonStatus();
  if (!status.running || !status.pid) {
    await fs.rm(pidFilePath(), { force: true });
    return { stopped: false, pid: null };
  }

  try {
    process.kill(status.pid, "SIGTERM");
  } catch {
    // ignore if already exited
  }
  await fs.rm(pidFilePath(), { force: true });
  return { stopped: true, pid: status.pid };
}

async function daemonTick(): Promise<void> {
  const replay = await replayOutbox().catch(() => null);
  if (replay && replay.replayed > 0) {
    console.log(
      `[${new Date().toISOString()}] Replayed ${replay.replayed} outbox event(s) (remaining: ${replay.remaining})`
    );
  }

  const leases = await readActiveLeases();
  const taskIds = Object.keys(leases);
  if (taskIds.length === 0) return;

  let changed = false;
  for (const taskId of taskIds) {
    const entry = leases[taskId];
    if (!entry) continue;
    try {
      const res = await apiRequest<{ fence: number; status: string }>(
        `/v1/tasks/${taskId}/lease/heartbeat`,
        {
          method: "POST",
          body: { fence: entry.fence, ttlSeconds: 45 },
        }
      );
      if (["completed", "failed", "cancelled"].includes(res.status)) {
        delete leases[taskId];
        changed = true;
      } else if (res.fence !== entry.fence) {
        leases[taskId] = { fence: res.fence };
        changed = true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("409") || msg.includes("404")) {
        delete leases[taskId];
        changed = true;
      }
    }
  }
  if (changed) {
    await writeActiveLeases(leases);
  }
}

export async function runDaemonLoop(): Promise<void> {
  const home = getInstantDevHome();
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(pidFilePath(), String(process.pid), "utf8");
  console.log(`[${new Date().toISOString()}] InstantDev daemon started (pid ${process.pid})`);

  let stopped = false;
  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    await fs.rm(pidFilePath(), { force: true });
    console.log(`[${new Date().toISOString()}] InstantDev daemon stopped`);
    process.exit(0);
  };

  process.on("SIGTERM", () => void cleanup());
  process.on("SIGINT", () => void cleanup());

  await daemonTick();
  const timer = setInterval(() => {
    void daemonTick();
  }, HEARTBEAT_INTERVAL_MS);

  // Keep process alive until SIGINT/SIGTERM
  await new Promise<void>((resolve) => {
    process.once("exit", () => {
      clearInterval(timer);
      resolve();
    });
  });
}
