export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export interface StreamChatOptions {
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  apiKey?: string | null;
  timeoutMs?: number;
  onToken?: (token: string) => void;
}

export interface AdapterChatResult {
  content: string;
  input_tokens: number;
  output_tokens: number;
  token_source: "provider_reported" | "estimated";
  adapter_name: string;
  adapter_version: string;
  duration_ms: number;
}

export const ADAPTER_NAME = "@aigov/adapters-openai";
export const ADAPTER_VERSION = "0.1.0";

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class OpenAICompatibleAdapter {
  async streamChat(opts: StreamChatOptions): Promise<AdapterChatResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("Request timed out")),
      opts.timeoutMs ?? 30_000
    );

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (opts.apiKey) {
        headers["Authorization"] = `Bearer ${opts.apiKey}`;
      }

      const url = `${opts.baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
      const res = await fetch(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: opts.model,
          messages: opts.messages,
          stream: true,
          stream_options: { include_usage: true },
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`Provider error (${res.status}): ${errText}`);
      }
      if (!res.body) {
        throw new Error("Provider returned an empty response body.");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let content = "";
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let sawDone = false;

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
          if (data === "[DONE]") {
            sawDone = true;
            continue;
          }

          let parsed: {
            choices?: Array<{ delta?: { content?: string } }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          try {
            parsed = JSON.parse(data);
          } catch {
            throw new Error(`Malformed SSE JSON chunk: ${data}`);
          }

          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            content += delta;
            opts.onToken?.(delta);
          }
          if (parsed.usage) {
            if (typeof parsed.usage.prompt_tokens === "number") {
              inputTokens = parsed.usage.prompt_tokens;
            }
            if (typeof parsed.usage.completion_tokens === "number") {
              outputTokens = parsed.usage.completion_tokens;
            }
          }
        }
      }

      if (!sawDone && content.length === 0) {
        throw new Error("Stream ended prematurely without [DONE] or content.");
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

  async probeModels(baseUrl: string, apiKey?: string | null): Promise<string[]> {
    const headers: Record<string, string> = {};
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/models`, {
      headers,
    });
    if (!res.ok) {
      throw new Error(`Probe failed (${res.status})`);
    }
    const body = (await res.json()) as { data?: Array<{ id: string }> };
    return (body.data ?? []).map((m) => m.id);
  }
}
