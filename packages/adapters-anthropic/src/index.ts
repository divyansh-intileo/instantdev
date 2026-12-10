export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface AnthropicStreamOptions {
  baseUrl?: string;
  model: string;
  messages: ChatMessage[];
  apiKey: string;
  maxTokens?: number;
  timeoutMs?: number;
  onToken?: (token: string) => void;
}

export interface AnthropicChatResult {
  content: string;
  input_tokens: number;
  output_tokens: number;
  token_source: "provider_reported" | "estimated";
  adapter_name: string;
  adapter_version: string;
  duration_ms: number;
}

export const ADAPTER_NAME = "@aigov/adapters-anthropic";
export const ADAPTER_VERSION = "0.1.0";

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Translate provider-neutral messages into Anthropic's separate `system` field
 * and user-first alternating `messages` array.
 */
export function toAnthropicPayload(messages: ChatMessage[]) {
  const systemParts: string[] = [];
  const turns: Array<{ role: "user" | "assistant"; content: string }> = [];

  for (const m of messages) {
    if (m.role === "system") {
      systemParts.push(m.content);
      continue;
    }
    const role: "user" | "assistant" = m.role === "assistant" ? "assistant" : "user";
    const prev = turns.at(-1);
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${m.content}`;
    } else {
      turns.push({ role, content: m.content });
    }
  }

  if (turns[0]?.role === "assistant") {
    turns.unshift({ role: "user", content: "[Continued conversation]" });
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: turns,
  };
}

export class AnthropicAdapter {
  async streamChat(opts: AnthropicStreamOptions): Promise<AnthropicChatResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("Request timed out")),
      opts.timeoutMs ?? 30_000
    );

    try {
      const baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
      const payload = toAnthropicPayload(opts.messages);

      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": opts.apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: opts.model,
          max_tokens: opts.maxTokens ?? 4096,
          ...(payload.system ? { system: payload.system } : {}),
          messages: payload.messages,
          stream: true,
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`Anthropic API error (${res.status}): ${errText}`);
      }
      if (!res.body) {
        throw new Error("Anthropic API returned an empty response body.");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let content = "";
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let sawStop = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();

          let parsed: {
            type?: string;
            delta?: { type?: string; text?: string };
            message?: { usage?: { input_tokens?: number } };
            usage?: { output_tokens?: number };
          };
          try {
            parsed = JSON.parse(data);
          } catch {
            throw new Error(`Malformed SSE JSON chunk: ${data}`);
          }

          if (parsed.type === "message_start" && parsed.message?.usage?.input_tokens !== undefined) {
            inputTokens = parsed.message.usage.input_tokens;
          }
          if (parsed.type === "content_block_delta" && parsed.delta?.text) {
            content += parsed.delta.text;
            opts.onToken?.(parsed.delta.text);
          }
          if (parsed.type === "message_delta" && parsed.usage?.output_tokens !== undefined) {
            outputTokens = parsed.usage.output_tokens;
          }
          if (parsed.type === "message_stop") {
            sawStop = true;
          }
        }
      }

      if (!sawStop && content.length === 0) {
        throw new Error("Anthropic stream ended prematurely without message_stop.");
      }

      const tokenSource =
        inputTokens !== null && outputTokens !== null
          ? "provider_reported"
          : "estimated";

      return {
        content,
        input_tokens:
          inputTokens ??
          estimateTokens(opts.messages.map((m) => m.content).join("\n")),
        output_tokens: outputTokens ?? estimateTokens(content),
        token_source: tokenSource,
        adapter_name: ADAPTER_NAME,
        adapter_version: ADAPTER_VERSION,
        duration_ms: Date.now() - start,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
