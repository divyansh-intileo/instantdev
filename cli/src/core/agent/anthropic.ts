import { z } from "zod";
import { loadProviderSecrets } from "../auth.js";
import { AgentBudgetError, type AgentMessage, type ToolModel } from "./loop.js";

const tokenCount = z.number().int().nonnegative();
const responseSchema = z.object({
  stop_reason: z.string(),
  content: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.literal("tool_use"), id: z.string().min(1), name: z.string(), input: z.unknown() }),
  ])),
  usage: z.object({
    input_tokens: tokenCount,
    output_tokens: tokenCount,
    cache_read_input_tokens: tokenCount.optional(),
    cache_creation_input_tokens: tokenCount.optional(),
  }),
});

function toProviderMessage(message: AgentMessage) {
  switch (message.role) {
    case "user":
      return { role: "user", content: message.text };
    case "assistant":
      return {
        role: "assistant",
        content: [
          ...(message.text ? [{ type: "text", text: message.text }] : []),
          ...message.calls.map((call) => ({ type: "tool_use", ...call })),
        ],
      };
    case "tool":
      return {
        role: "user",
        content: message.results.map(({ id, content, failed }) => ({
          type: "tool_result",
          tool_use_id: id,
          content,
          is_error: failed,
        })),
      };
  }
}

export async function anthropicToolTurn(
  input: Parameters<ToolModel["turn"]>[0],
  onRateLimit: () => never,
): ReturnType<ToolModel["turn"]> {
  input.signal.throwIfAborted();
  const apiKey = process.env.ANTHROPIC_API_KEY ?? (await loadProviderSecrets()).anthropicApiKey;
  if (!apiKey) throw new Error("Connect Claude or set ANTHROPIC_API_KEY to use agent mode.");
  const body = {
    model: input.model,
    system: input.system,
    messages: input.messages.map(toProviderMessage),
    ...(input.tools.length ? {
      tools: input.tools.map(({ name, description, inputSchema }) => ({
        name, description, input_schema: inputSchema,
      })),
    } : {}),
  };
  const request = async (suffix: string, body: unknown) => {
    const res = await fetch(`https://api.anthropic.com/v1/messages${suffix}`, {
      method: "POST",
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(45_000)]),
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429) onRateLimit();
    if (!res.ok) throw new Error(`Anthropic agent API error: ${res.status}`);
    return res.json() as Promise<unknown>;
  };
  const counted = z.object({ input_tokens: tokenCount }).parse(await request("/count_tokens", body));
  const maxTokens = Math.min(4096, input.remainingTokens - counted.input_tokens);
  if (maxTokens < 1) throw new AgentBudgetError("Agent token budget cannot fit another model turn.");
  const result = responseSchema.parse(await request("", { ...body, max_tokens: maxTokens }));
  return {
    text: result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join(""),
    calls: result.stop_reason === "tool_use"
      ? result.content.flatMap((block) => block.type === "tool_use" ? [{ id: block.id, name: block.name, input: block.input }] : [])
      : [],
    usage: {
      in: result.usage.input_tokens + (result.usage.cache_creation_input_tokens ?? 0),
      out: result.usage.output_tokens,
      cached: result.usage.cache_read_input_tokens ?? 0,
    },
    complete: result.stop_reason === "end_turn",
  };
}
