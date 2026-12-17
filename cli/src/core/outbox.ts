import fs from "node:fs/promises";
import path from "node:path";
import { apiRequest } from "./api.js";
import { getInstantDevHome } from "./auth.js";

export interface OutboxItem {
  taskId: string;
  type: string;
  actor: { kind: "user" | "agent" | "system"; id: string };
  payload: Record<string, unknown>;
  idempotencyKey: string;
  at: string;
}

function outboxPath(): string {
  return path.join(getInstantDevHome(), "outbox", "events.jsonl");
}

export async function enqueueOutbox(item: OutboxItem, maxMB = 50): Promise<void> {
  const file = outboxPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    const st = await fs.stat(file);
    if (st.size >= maxMB * 1024 * 1024) {
      throw new Error(`Outbox size cap (${maxMB}MB) reached`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await fs.appendFile(file, JSON.stringify(item) + "\n", "utf8");
}

export async function readOutbox(): Promise<OutboxItem[]> {
  try {
    const raw = await fs.readFile(outboxPath(), "utf8");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as OutboxItem);
  } catch {
    return [];
  }
}

export async function replaceOutbox(items: OutboxItem[]): Promise<void> {
  const file = outboxPath();
  if (items.length === 0) {
    await clearOutbox();
    return;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const body = items.map((item) => JSON.stringify(item)).join("\n") + "\n";
  await fs.writeFile(file, body, "utf8");
}

export async function clearOutbox(): Promise<void> {
  await fs.rm(outboxPath(), { force: true });
}

function isNetworkOrServerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("fetch failed") ||
    msg.includes("ECONNREFUSED") ||
    msg.includes("ENOTFOUND") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("ECONNRESET") ||
    msg.includes("HTTP 5")
  );
}

/**
 * Replays queued outbox events in FIFO order against the control plane.
 * Stops on network/5xx failure and preserves remaining items for later retry.
 */
export async function replayOutbox(): Promise<{
  replayed: number;
  dropped: number;
  remaining: number;
  offline: boolean;
}> {
  const items = await readOutbox();
  if (items.length === 0) {
    return { replayed: 0, dropped: 0, remaining: 0, offline: false };
  }

  let replayed = 0;
  let dropped = 0;
  let offlineTaskIdMap: string | null = null;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    let targetTaskId = item.taskId;

    if (targetTaskId === "offline") {
      if (item.type === "task.created" && typeof item.payload.projectId === "string") {
        try {
          const created = await apiRequest<{ id: string }>("/v1/tasks", {
            method: "POST",
            body: {
              projectId: item.payload.projectId,
              title: String(item.payload.title ?? "Offline task").slice(0, 120),
              spec: String(item.payload.spec ?? item.payload.title ?? ""),
            },
          });
          offlineTaskIdMap = created.id;
          replayed += 1;
          continue;
        } catch (err) {
          if (isNetworkOrServerError(err)) {
            await replaceOutbox(items.slice(i));
            return { replayed, dropped, remaining: items.length - i, offline: true };
          }
          dropped += 1;
          continue;
        }
      } else if (offlineTaskIdMap) {
        targetTaskId = offlineTaskIdMap;
      } else {
        dropped += 1;
        continue;
      }
    }

    try {
      await apiRequest(`/v1/tasks/${targetTaskId}/events`, {
        method: "POST",
        body: {
          events: [
            {
              type: item.type,
              actor: item.actor,
              payload: item.payload,
              idempotencyKey: item.idempotencyKey,
              at: item.at,
            },
          ],
        },
      });
      replayed += 1;
    } catch (err) {
      if (isNetworkOrServerError(err)) {
        await replaceOutbox(items.slice(i));
        return { replayed, dropped, remaining: items.length - i, offline: true };
      }
      // Non-retryable 4xx (e.g. deleted task): drop this item so queue doesn't wedge
      dropped += 1;
    }
  }

  await clearOutbox();
  return { replayed, dropped, remaining: 0, offline: false };
}
