import WebSocket from "ws";
import { loadConfig, loadTokens } from "./auth.js";

export async function subscribeChannel(
  channel: string,
  lastSeq: number,
  onMessage: (msg: { op: string; event?: Record<string, unknown>; command?: Record<string, unknown> }) => void
): Promise<{ close: () => void }> {
  const cfg = await loadConfig();
  const tokens = await loadTokens();
  const wsBase = cfg.apiUrl.replace(/^http/, "ws").replace(/\/$/, "");
  const ws = new WebSocket(
    `${wsBase}/ws${tokens ? `?token=${encodeURIComponent(tokens.accessToken)}` : ""}`
  );

  ws.on("error", () => {
    // Callers can continue via polling when the socket is unavailable.
  });

  ws.on("open", () => {
    ws.send(JSON.stringify({ op: "sub", channel, lastSeq }));
  });

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as {
        op: string;
        event?: Record<string, unknown>;
        command?: Record<string, unknown>;
      };
      onMessage(msg);
      if (msg.op === "command" && msg.command?.id) {
        ws.send(JSON.stringify({ op: "ack", commandId: String(msg.command.id) }));
      }
    } catch {
      // ignore malformed frames
    }
  });

  return {
    close: () => ws.close(),
  };
}
