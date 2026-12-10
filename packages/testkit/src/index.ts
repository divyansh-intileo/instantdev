import http from "node:http";
import type { AddressInfo } from "node:net";

export type FaultMode =
  | "none"
  | "rate_limit_429"
  | "mid_stream_drop"
  | "malformed_sse"
  | "timeout";

export interface FakeProviderOptions {
  /** Canned response chunks to stream. */
  chunks?: string[];
  /** Fault injection mode for testing adapter resilience. */
  fault?: FaultMode;
  /** Simulated usage counts returned in the final chunk/event. */
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

export interface FakeProviderServer {
  url: string;
  setFault(fault: FaultMode): void;
  setChunks(chunks: string[]): void;
  close(): Promise<void>;
}

/**
 * Deterministic in-process HTTP server simulating OpenAI `/v1/chat/completions`
 * and Anthropic `/v1/messages` streaming/non-streaming responses plus fault injection.
 */
export async function startFakeProvider(
  initial: FakeProviderOptions = {}
): Promise<FakeProviderServer> {
  let fault: FaultMode = initial.fault ?? "none";
  let chunks: string[] = initial.chunks ?? ["Hello", " from", " fake", " provider."];
  const usage = initial.usage ?? { input_tokens: 12, output_tokens: 4 };

  const server = http.createServer(async (req, res) => {
    // Drain request body
    for await (const _chunk of req) {
      // no-op
    }

    if (fault === "timeout") {
      // Intentionally leave connection open until client times out
      return;
    }

    if (fault === "rate_limit_429") {
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": "1",
      });
      res.end(JSON.stringify({ error: { message: "Rate limit exceeded", type: "rate_limit_error" } }));
      return;
    }

    const isAnthropic = req.url?.startsWith("/v1/messages");
    const isOpenAI = req.url?.startsWith("/v1/chat/completions");

    if (!isAnthropic && !isOpenAI) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    if (fault === "malformed_sse") {
      res.write("data: {not-valid-json\n\n");
      res.end();
      return;
    }

    for (let i = 0; i < chunks.length; i++) {
      const token = chunks[i];
      if (fault === "mid_stream_drop" && i === Math.floor(chunks.length / 2)) {
        res.destroy(new Error("Simulated mid-stream TCP reset"));
        return;
      }

      if (isOpenAI) {
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl_fake",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: token }, finish_reason: null }],
          })}\n\n`
        );
      } else {
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: token },
          })}\n\n`
        );
      }
    }

    if (isOpenAI) {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl_fake",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: usage.input_tokens,
            completion_tokens: usage.output_tokens,
            total_tokens: usage.input_tokens + usage.output_tokens,
          },
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
    } else {
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: usage.output_tokens },
        })}\n\n`
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
    }

    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    setFault(next: FaultMode) {
      fault = next;
    },
    setChunks(next: string[]) {
      chunks = next;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
