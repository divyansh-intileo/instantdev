import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeProvider, type FakeProviderServer } from "./index.js";

describe("@aigov/testkit", () => {
  let server: FakeProviderServer;

  beforeAll(async () => {
    server = await startFakeProvider();
  });

  afterAll(async () => {
    await server.close();
  });

  it("streams OpenAI-compatible SSE chunks and [DONE]", async () => {
    server.setFault("none");
    const res = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "fake", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Hello");
    expect(body).toContain("data: [DONE]");
  });

  it("streams Anthropic-compatible SSE events", async () => {
    server.setFault("none");
    const res = await fetch(`${server.url}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-fake", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("event: content_block_delta");
    expect(body).toContain("event: message_stop");
  });

  it("injects 429 rate limit faults", async () => {
    server.setFault("rate_limit_429");
    const res = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(429);
    server.setFault("none");
  });
});
