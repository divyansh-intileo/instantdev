import { EventEmitter } from "node:events";
import { Redis } from "ioredis";

export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string): Promise<unknown>;
  on(event: "message", cb: (channel: string, message: string) => void): unknown;
  quit(): Promise<unknown>;
}

class MemoryRedis extends EventEmitter {
  private store = new Map<string, { value: string; expiresAt?: number }>();
  private static bus = new EventEmitter();

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ...args: unknown[]): Promise<string> {
    let expiresAt: number | undefined;
    if (args[0] === "EX" && typeof args[1] === "number") {
      expiresAt = Date.now() + args[1] * 1000;
    }
    this.store.set(key, { value, ...(expiresAt ? { expiresAt } : {}) });
    return "OK";
  }

  async incr(key: string): Promise<number> {
    const cur = Number((await this.get(key)) ?? "0");
    const next = cur + 1;
    const existing = this.store.get(key);
    this.store.set(key, {
      value: String(next),
      ...(existing?.expiresAt ? { expiresAt: existing.expiresAt } : {}),
    });
    return next;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const entry = this.store.get(key);
    if (!entry) return 0;
    entry.expiresAt = Date.now() + seconds * 1000;
    return 1;
  }

  async publish(channel: string, message: string): Promise<number> {
    MemoryRedis.bus.emit(`chan:${channel}`, channel, message);
    return 1;
  }

  async subscribe(channel: string): Promise<number> {
    MemoryRedis.bus.on(`chan:${channel}`, (ch: string, msg: string) => {
      this.emit("message", ch, msg);
    });
    return 1;
  }

  async quit(): Promise<string> {
    this.removeAllListeners();
    return "OK";
  }
}

export interface RedisClients {
  cmd: RedisLike;
  sub: RedisLike;
  isMemory: boolean;
}

export function createRedisClients(redisUrl: string): RedisClients {
  if (!redisUrl || redisUrl === "memory") {
    return {
      cmd: new MemoryRedis() as unknown as RedisLike,
      sub: new MemoryRedis() as unknown as RedisLike,
      isMemory: true,
    };
  }
  const cmd = new Redis(redisUrl, { maxRetriesPerRequest: null }) as unknown as RedisLike;
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: null }) as unknown as RedisLike;
  return { cmd, sub, isMemory: false };
}
