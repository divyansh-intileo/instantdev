import fs from "node:fs/promises";
import path from "node:path";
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

export async function clearOutbox(): Promise<void> {
  await fs.rm(outboxPath(), { force: true });
}
