export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export type AgentMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls: ToolCall[] }
  | { role: "tool"; results: Array<{ id: string; content: string; failed: boolean }> };

export interface AgentUsage {
  in: number;
  out: number;
  cached: number;
}

export interface ToolModel {
  turn(input: {
    model: string;
    system: string;
    messages: AgentMessage[];
    tools: ToolDefinition[];
    remainingTokens: number;
    signal: AbortSignal;
  }): Promise<{ text: string; calls: ToolCall[]; usage: AgentUsage; complete: boolean }>;
}

export class AgentBudgetError extends Error {}

export async function runAgentLoop(opts: {
  adapter: ToolModel;
  model: string;
  system: string;
  prompt: string;
  tools: ToolDefinition[];
  execute: (call: ToolCall) => Promise<unknown>;
  usage: AgentUsage;
  tokenBudget: number;
  maxTurns: number;
  maxCalls: number;
  signal: AbortSignal;
}): Promise<string> {
  const messages: AgentMessage[] = [{ role: "user", text: opts.prompt }];
  let callsUsed = 0;
  for (let turn = 0; turn < opts.maxTurns; turn++) {
    opts.signal.throwIfAborted();
    const remainingTokens = opts.tokenBudget - opts.usage.in - opts.usage.out - opts.usage.cached;
    if (remainingTokens <= 0) throw new AgentBudgetError("Agent token budget exhausted.");
    const result = await opts.adapter.turn({
      model: opts.model,
      system: opts.system,
      messages,
      tools: opts.tools,
      remainingTokens,
      signal: opts.signal,
    });
    opts.usage.in += result.usage.in;
    opts.usage.out += result.usage.out;
    opts.usage.cached += result.usage.cached;
    opts.signal.throwIfAborted();
    if (opts.usage.in + opts.usage.out + opts.usage.cached > opts.tokenBudget) {
      throw new AgentBudgetError("Agent token budget exceeded.");
    }
    if (result.complete && result.calls.length === 0 && result.text.trim()) return result.text;
    if (result.complete || !result.calls.length) throw new Error("Model stopped before completing the task.");
    if (turn + 1 === opts.maxTurns || callsUsed + result.calls.length > opts.maxCalls) {
      throw new AgentBudgetError("Agent turn or tool call limit reached.");
    }
    if (new Set(result.calls.map((call) => call.id)).size !== result.calls.length) {
      throw new Error("Model returned duplicate tool call IDs.");
    }
    callsUsed += result.calls.length;
    messages.push({ role: "assistant", text: result.text, calls: result.calls });
    const results: Extract<AgentMessage, { role: "tool" }>["results"] = [];
    for (const call of result.calls) {
      opts.signal.throwIfAborted();
      const value = opts.tools.some((tool) => tool.name === call.name)
        ? await opts.execute(call)
        : { error: "Tool is unavailable under the execution policy." };
      opts.signal.throwIfAborted();
      results.push({
        id: call.id,
        content: JSON.stringify(value),
        failed: typeof value === "object" && value !== null && "error" in value,
      });
    }
    messages.push({ role: "tool", results });
  }
  throw new AgentBudgetError("Agent turn limit reached.");
}
