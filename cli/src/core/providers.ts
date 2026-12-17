import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { anthropicToolTurn } from "./agent/anthropic.js";
import type { ToolModel } from "./agent/loop.js";
import { loadProviderSecrets } from "./auth.js";

const execFileAsync = promisify(execFile);

export interface ProviderInvokeInput {
  model: string;
  promptMasked: string;
  contextSummary?: string;
  recentTurns?: Array<{ user: string; assistant: string }>;
}

export interface ProviderInvokeResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  proposedEdits?: Array<{ path: string; content: string }>;
  proposedCommands?: string[];
}

export class ModelLimitError extends Error {
  constructor(public readonly model: string, public readonly retryAfterSeconds?: number) {
    super(`Model limit reached for ${model}`);
  }
}

export interface ProviderAdapter {
  name: string;
  invoke(input: ProviderInvokeInput): Promise<ProviderInvokeResult>;
  turn?: ToolModel["turn"];
  estimateTokens(text: string): number;
  detectLimit(err: unknown): boolean;
}

export class ClaudeAdapter implements ProviderAdapter {
  name = "anthropic";
  turn(input: Parameters<ToolModel["turn"]>[0]): ReturnType<ToolModel["turn"]> {
    return anthropicToolTurn(input, () => { throw new ModelLimitError(input.model); });
  }
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
  detectLimit(err: unknown): boolean {
    return err instanceof ModelLimitError || String(err).includes("429");
  }
  async invoke(input: ProviderInvokeInput): Promise<ProviderInvokeResult> {
    const secrets = await loadProviderSecrets();
    const apiKey = process.env.ANTHROPIC_API_KEY ?? secrets.anthropicApiKey;
    if (!apiKey) {
      throw new Error(
        "Claude is not connected. Run 'instantdev connect claude' (or '/connect claude') or set ANTHROPIC_API_KEY."
      );
    }
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(45_000),
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: input.model,
        max_tokens: 2048,
        ...(input.contextSummary ? { system: input.contextSummary } : {}),
        messages: [
          ...(input.recentTurns ?? []).flatMap((t) => [
            { role: "user" as const, content: t.user },
            { role: "assistant" as const, content: t.assistant },
          ]),
          { role: "user" as const, content: input.promptMasked },
        ],
      }),
    });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "60");
      throw new ModelLimitError(input.model, retryAfter);
    }
    if (!res.ok) {
      throw new Error(`Anthropic API error: ${res.status}`);
    }
    const data = (await res.json()) as {
      content?: Array<{ text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
    };
    return {
      text: data.content?.map((c) => c.text ?? "").join("") ?? "",
      tokensIn: data.usage?.input_tokens ?? this.estimateTokens(input.promptMasked),
      tokensOut: data.usage?.output_tokens ?? 100,
      tokensCached: data.usage?.cache_read_input_tokens ?? 0,
    };
  }
}

export class LocalLlmAdapter implements ProviderAdapter {
  name = "local-llm";
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
  detectLimit(err: unknown): boolean {
    return err instanceof ModelLimitError;
  }
  async invoke(input: ProviderInvokeInput): Promise<ProviderInvokeResult> {
    const secrets = await loadProviderSecrets();
    const baseUrl = (
      process.env.LOCAL_LLM_URL ??
      secrets.localLlmUrl ??
      "http://127.0.0.1:11434/v1"
    ).replace(/\/$/, "");
    const apiKey = process.env.LOCAL_LLM_API_KEY ?? secrets.localLlmApiKey;
    const modelName = input.model.startsWith("local-") ? input.model.slice(6) : input.model;

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(45_000),
      headers,
      body: JSON.stringify({
        model: modelName,
        messages: [
          ...(input.contextSummary ? [{ role: "system", content: input.contextSummary }] : []),
          ...(input.recentTurns ?? []).flatMap((t) => [
            { role: "user", content: t.user },
            { role: "assistant", content: t.assistant },
          ]),
          { role: "user", content: input.promptMasked },
        ],
      }),
    });
    if (res.status === 429) throw new ModelLimitError(input.model);
    if (!res.ok) throw new Error(`Local LLM error (${baseUrl}): ${res.status}`);
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = data.choices?.[0]?.message?.content ?? "";
    return {
      text,
      tokensIn: data.usage?.prompt_tokens ?? this.estimateTokens(input.promptMasked),
      tokensOut: data.usage?.completion_tokens ?? this.estimateTokens(text),
      tokensCached: 0,
    };
  }
}

export class AntigravityAdapter implements ProviderAdapter {
  name = "antigravity";
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
  detectLimit(err: unknown): boolean {
    return err instanceof ModelLimitError || String(err).includes("429");
  }
  async invoke(input: ProviderInvokeInput): Promise<ProviderInvokeResult> {
    const secrets = await loadProviderSecrets();
    const cliCmd = process.env.ANTIGRAVITY_CMD ?? secrets.antigravityCommand;
    const apiKey = process.env.ANTIGRAVITY_API_KEY ?? secrets.antigravityApiKey;
    const customUrl = process.env.ANTIGRAVITY_URL ?? secrets.antigravityUrl;

    // 1. Local Antigravity CLI / agent command if configured
    if (cliCmd) {
      const [bin, ...baseArgs] = cliCmd.split(/\s+/).filter(Boolean);
      if (!bin) throw new Error("Invalid Antigravity command");
      const fullPrompt = input.contextSummary
        ? `${input.contextSummary}\n\n${input.promptMasked}`
        : input.promptMasked;
      const { stdout } = await execFileAsync(bin, [...baseArgs, fullPrompt], {
        maxBuffer: 10 * 1024 * 1024,
      });
      const text = stdout.trim();
      return {
        text,
        tokensIn: this.estimateTokens(fullPrompt),
        tokensOut: this.estimateTokens(text),
        tokensCached: 0,
      };
    }

    // 2. HTTP API (custom Antigravity endpoint or Gemini API key)
    if (apiKey) {
      const geminiModel = input.model.startsWith("gemini-") ? input.model : "gemini-2.5-flash";
      const endpoint = customUrl
        ? customUrl
        : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const isGemini = !customUrl;
      const res = await fetch(endpoint, {
        method: "POST",
        signal: AbortSignal.timeout(45_000),
        headers: {
          "Content-Type": "application/json",
          ...(isGemini ? {} : { Authorization: `Bearer ${apiKey}` }),
        },
        body: JSON.stringify(
          isGemini
            ? {
                ...(input.contextSummary
                  ? { systemInstruction: { parts: [{ text: input.contextSummary }] } }
                  : {}),
                contents: [
                  ...(input.recentTurns ?? []).flatMap((t) => [
                    { role: "user", parts: [{ text: t.user }] },
                    { role: "model", parts: [{ text: t.assistant }] },
                  ]),
                  { role: "user", parts: [{ text: input.promptMasked }] },
                ],
              }
            : {
                model: input.model,
                messages: [
                  ...(input.contextSummary ? [{ role: "system", content: input.contextSummary }] : []),
                  ...(input.recentTurns ?? []).flatMap((t) => [
                    { role: "user", content: t.user },
                    { role: "assistant", content: t.assistant },
                  ]),
                  { role: "user", content: input.promptMasked },
                ],
              }
        ),
      });
      if (res.status === 429) throw new ModelLimitError(input.model, 60);
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Antigravity/Gemini API error (${res.status}): ${body.slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = isGemini
        ? data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? ""
        : data.choices?.[0]?.message?.content ?? "";
      return {
        text,
        tokensIn: this.estimateTokens(input.promptMasked),
        tokensOut: this.estimateTokens(text),
        tokensCached: 0,
      };
    }

    throw new Error(
      "Antigravity is not connected. Run 'instantdev connect antigravity' (or '/connect antigravity')."
    );
  }
}

export class StubProviderAdapter implements ProviderAdapter {
  name = "stub";
  constructor(private readonly opts: { simulateLimit?: boolean } = {}) {}
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
  detectLimit(err: unknown): boolean {
    return err instanceof ModelLimitError;
  }
  async invoke(input: ProviderInvokeInput): Promise<ProviderInvokeResult> {
    if (this.opts.simulateLimit) {
      throw new ModelLimitError(input.model, 30);
    }
    const ctxInfo = input.contextSummary ? `[ctx:${input.contextSummary.slice(0, 60)}] ` : "";
    const text = `Stub response for: ${ctxInfo}${input.promptMasked}`;
    return {
      text,
      tokensIn: this.estimateTokens(input.promptMasked),
      tokensOut: this.estimateTokens(text),
      tokensCached: 0,
    };
  }
}

export function selectProviderAdapter(model: string): ProviderAdapter {
  if (process.env.INSTANTDEV_STUB_PROVIDER === "1") {
    return new StubProviderAdapter();
  }
  if (model.startsWith("local-")) return new LocalLlmAdapter();
  if (model.startsWith("antigravity") || model.startsWith("gemini-")) return new AntigravityAdapter();
  return new ClaudeAdapter();
}

export async function discoverProviderModels(): Promise<{
  gemini: string[];
  claude: string[];
  local: string[];
}> {
  const secrets = await loadProviderSecrets();
  const result = { gemini: [] as string[], claude: [] as string[], local: [] as string[] };

  const geminiKey = process.env.ANTIGRAVITY_API_KEY ?? secrets.antigravityApiKey;
  if (geminiKey && !secrets.antigravityUrl) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`
      );
      if (res.ok) {
        const data = (await res.json()) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
        };
        result.gemini = (data.models ?? [])
          .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
          .map((m) => (m.name ?? "").replace(/^models\//, ""))
          .filter(Boolean);
      }
    } catch {
      // ignore offline
    }
  }

  if (process.env.ANTHROPIC_API_KEY ?? secrets.anthropicApiKey) {
    result.claude = [
      "claude-sonnet-4-20250514",
      "claude-3-7-sonnet-latest",
      "claude-3-5-haiku-latest",
    ];
  }

  const localUrl = (
    process.env.LOCAL_LLM_URL ??
    secrets.localLlmUrl ??
    "http://127.0.0.1:11434/v1"
  ).replace(/\/$/, "");
  try {
    const res = await fetch(`${localUrl}/models`);
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      result.local = (data.data ?? [])
        .map((m) => (m.id ? (m.id.startsWith("local-") ? m.id : `local-${m.id}`) : ""))
        .filter(Boolean);
    }
  } catch {
    // local LLM not running
  }

  return result;
}
