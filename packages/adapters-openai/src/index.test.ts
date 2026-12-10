import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeProvider, type FakeProviderServer } from "@aigov/testkit";
import { OpenAICompatibleAdapter } from "./index.js";

describe("@aigov/adapters-openai", () => {
  let server: FakeProviderServer;
  const adapter = new OpenAICompatibleAdapter();

  beforeAll(async () => {
    server = await startFakeProvider();
  });

  afterAll(async () => {
    await server.close();
  });

  it("streams response and captures provider_reported usage", async () => {
    server.setFault("none");
    const streamed: string[] = [];
    const result = await adapter.streamChat({
      baseUrl: server.url,
      model: "llama3.1:8b",
      messages: [{ role: "user", content: "Hello" }],
      onToken: (t) => streamed.push(t),
    });

    expect(result.content).toBe("Hello from fake provider.");
    expect(streamed.join("")).toBe("Hello from fake provider.");
    expect(result.token_source).toBe("provider_reported");
    expect(result.input_tokens).toBe(12);
    expect(result.output_tokens).toBe(4);
  });

  it("handles 429, malformed SSE, and timeout faults", async () => {
    server.setFault("rate_limit_429");
    await expect(
      adapter.streamChat({
        baseUrl: server.url,
        model: "llama3.1:8b",
        messages: [{ role: "user", content: "Hello" }],
      })
    ).rejects.toThrow("429");

    server.setFault("malformed_sse");
    await expect(
      adapter.streamChat({
        baseUrl: server.url,
        model: "llama3.1:8b",
        messages: [{ role: "user", content: "Hello" }],
      })
    ).rejects.toThrow("Malformed SSE");

    server.setFault("timeout");
    await expect(
      adapter.streamChat({
        baseUrl: server.url,
        model: "llama3.1:8b",
        messages: [{ role: "user", content: "Hello" }],
        timeoutMs: 100,
      })
    ).rejects.toThrow();

    server.setFault("none");
  });
});
