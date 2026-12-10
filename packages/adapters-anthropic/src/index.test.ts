import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeProvider, type FakeProviderServer } from "@aigov/testkit";
import { AnthropicAdapter, toAnthropicPayload } from "./index.js";

describe("@aigov/adapters-anthropic", () => {
  let server: FakeProviderServer;
  const adapter = new AnthropicAdapter();

  beforeAll(async () => {
    server = await startFakeProvider();
  });

  afterAll(async () => {
    await server.close();
  });

  it("extracts system messages and enforces alternating turns", () => {
    const payload = toAnthropicPayload([
      { role: "system", content: "Be concise." },
      { role: "user", content: "Hi" },
      { role: "user", content: "How are you?" },
    ]);
    expect(payload.system).toBe("Be concise.");
    expect(payload.messages).toEqual([
      { role: "user", content: "Hi\n\nHow are you?" },
    ]);
  });

  it("streams Anthropic SSE events and handles faults", async () => {
    server.setFault("none");
    const result = await adapter.streamChat({
      baseUrl: server.url,
      model: "claude-3-7-sonnet",
      apiKey: "sk-ant-fake",
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(result.content).toBe("Hello from fake provider.");
    expect(result.output_tokens).toBe(4);

    server.setFault("rate_limit_429");
    await expect(
      adapter.streamChat({
        baseUrl: server.url,
        model: "claude-3-7-sonnet",
        apiKey: "sk-ant-fake",
        messages: [{ role: "user", content: "Hello" }],
      })
    ).rejects.toThrow("429");
    server.setFault("none");
  });
});
