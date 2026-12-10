import type { Server as HttpServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { WsClientMessageSchema } from "@instantdev/shared";
import { getEnv } from "../config/env.js";
import { verifyAccessJwt, type AccessTokenPayload } from "../lib/crypto.js";
import type { RedisClients } from "../lib/redis.js";
import { CommandModel, EventModel, TaskModel } from "../db/models.js";

interface ClientState {
  ws: WebSocket;
  auth: AccessTokenPayload;
  channels: Set<string>;
  alive: boolean;
}

export class WsGateway {
  private wss: WebSocketServer;
  private clients = new Set<ClientState>();
  private channelSubscribers = new Map<string, Set<ClientState>>();
  private subscribedRedisChannels = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout;

  constructor(server: HttpServer, private readonly redis: RedisClients) {
    this.wss = new WebSocketServer({ server, path: "/ws" });

    this.redis.sub.on("message", (channel: string, message: string) => {
      const subs = this.channelSubscribers.get(channel);
      if (!subs) return;
      for (const client of subs) {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(message);
        }
      }
    });

    this.wss.on("connection", async (ws, req) => {
      const env = getEnv();
      try {
        const url = new URL(req.url ?? "/ws", `http://${req.headers.host ?? "localhost"}`);
        const authHeader = req.headers.authorization;
        const cookieHeader = req.headers.cookie ?? "";
        const cookieToken = cookieHeader
          .split(";")
          .map((c) => c.trim())
          .find((c) => c.startsWith("at="))
          ?.slice(3);

        const token =
          (authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined) ??
          url.searchParams.get("token") ??
          cookieToken;

        if (!token) {
          ws.close(4001, "AUTH_REQUIRED");
          return;
        }

        // Origin check for cookie-based WS upgrades
        if (!authHeader && !url.searchParams.get("token") && req.headers.origin) {
          const allowed = new URL(env.APP_URL).origin;
          if (req.headers.origin !== allowed && env.NODE_ENV === "production") {
            ws.close(4003, "ORIGIN_FORBIDDEN");
            return;
          }
        }

        const auth = await verifyAccessJwt(token, env.JWT_KID);
        const state: ClientState = { ws, auth, channels: new Set(), alive: true };
        this.clients.add(state);

        ws.on("pong", () => {
          state.alive = true;
        });

        ws.on("message", async (raw) => {
          try {
            const parsed = WsClientMessageSchema.safeParse(JSON.parse(raw.toString()));
            if (!parsed.success) {
              ws.send(JSON.stringify({ op: "error", code: "VALIDATION_ERROR", message: "Invalid WS message" }));
              return;
            }
            const msg = parsed.data;
            if (msg.op === "ping") {
              ws.send(JSON.stringify({ op: "pong" }));
              return;
            }
            if (msg.op === "sub") {
              await this.handleSub(state, msg.channel, msg.lastSeq);
              return;
            }
            if (msg.op === "unsub") {
              this.removeSub(state, msg.channel);
              return;
            }
            if (msg.op === "ack") {
              await CommandModel.updateOne(
                { _id: msg.commandId, orgId: state.auth.orgId },
                { $set: { ackAt: new Date() } }
              );
            }
          } catch {
            ws.send(JSON.stringify({ op: "error", code: "INTERNAL_ERROR", message: "WS message failed" }));
          }
        });

        ws.on("close", () => {
          for (const ch of state.channels) {
            this.removeSub(state, ch);
          }
          this.clients.delete(state);
        });
      } catch {
        ws.close(4001, "AUTH_INVALID");
      }
    });

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.alive) {
          client.ws.terminate();
          continue;
        }
        client.alive = false;
        client.ws.ping();
      }
    }, 15_000);
    this.heartbeatTimer.unref();
  }

  private async handleSub(state: ClientState, channel: string, lastSeq?: number): Promise<void> {
    let replayedCount = 0;

    if (channel.startsWith("task:")) {
      const taskId = channel.slice(5);
      const task = await TaskModel.findOne({ _id: taskId, orgId: state.auth.orgId }).lean();
      if (!task) {
        state.ws.send(JSON.stringify({ op: "error", code: "NOT_FOUND", message: "Task not found" }));
        return;
      }
      if (lastSeq !== undefined) {
        const missed = await EventModel.find({
          orgId: state.auth.orgId,
          taskId,
          seq: { $gt: lastSeq },
        })
          .sort({ seq: 1 })
          .lean();
        for (const ev of missed) {
          state.ws.send(JSON.stringify({ op: "event", channel, event: ev }));
          replayedCount++;
        }
      }
    } else if (channel.startsWith("org:")) {
      const orgId = channel.split(":")[1];
      if (orgId !== state.auth.orgId) {
        state.ws.send(JSON.stringify({ op: "error", code: "TENANT_MISMATCH", message: "Forbidden channel" }));
        return;
      }
    } else if (channel.startsWith("user:")) {
      const userId = channel.slice(5).split(":")[0];
      if (userId !== state.auth.sub) {
        state.ws.send(JSON.stringify({ op: "error", code: "RBAC_FORBIDDEN", message: "Forbidden channel" }));
        return;
      }
    } else if (channel.startsWith("runner:")) {
      const deviceId = channel.slice(7);
      if (state.auth.deviceId !== deviceId) {
        state.ws.send(JSON.stringify({ op: "error", code: "RBAC_FORBIDDEN", message: "Forbidden runner channel" }));
        return;
      }
    } else {
      state.ws.send(JSON.stringify({ op: "error", code: "VALIDATION_ERROR", message: "Unknown channel" }));
      return;
    }

    state.channels.add(channel);
    let subs = this.channelSubscribers.get(channel);
    if (!subs) {
      subs = new Set();
      this.channelSubscribers.set(channel, subs);
    }
    subs.add(state);

    if (!this.subscribedRedisChannels.has(channel)) {
      this.subscribedRedisChannels.add(channel);
      await this.redis.sub.subscribe(channel);
    }

    state.ws.send(JSON.stringify({ op: "subscribed", channel, replayedCount }));
  }

  private removeSub(state: ClientState, channel: string): void {
    state.channels.delete(channel);
    this.channelSubscribers.get(channel)?.delete(state);
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeatTimer);
    for (const client of this.clients) {
      client.ws.close(1001, "Server shutting down");
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
