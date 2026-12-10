import crypto from "node:crypto";
import {
  ContinuationContextPackSchema,
  type ContinuationContextPack,
} from "@aigov/schemas";

export interface TokenBudget {
  context_limit: number;
  output_reserve: number;
  verification_reserve: number;
  available_input_budget: number;
}

export interface ContextHealthSignals {
  total_tokens_estimated: number;
  context_limit: number;
  window_utilization: number;
  summary_age_turns: number;
  compactions_since_checkpoint: number;
  repeated_question_rate: number;
  needs_compaction: boolean;
}

export interface ContextMessage {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Stage-aware budget allocation reserving headroom for output and
 * independent verification/repair (§9.3).
 */
export function allocateTokenBudget(
  contextLimit = 8192,
  outputReserveRatio = 0.2,
  verificationReserveRatio = 0.1
): TokenBudget {
  const output_reserve = Math.max(256, Math.floor(contextLimit * outputReserveRatio));
  const verification_reserve = Math.max(
    128,
    Math.floor(contextLimit * verificationReserveRatio)
  );
  const available_input_budget = Math.max(
    512,
    contextLimit - output_reserve - verification_reserve
  );
  return {
    context_limit: contextLimit,
    output_reserve,
    verification_reserve,
    available_input_budget,
  };
}

/**
 * Normalize whitespace and deduplicate identical system/instruction blocks.
 * Truncate oversized tool/assistant messages with a pointer to the stored original.
 */
export function dedupeAndTrimMessages(
  messages: ContextMessage[],
  maxMessageChars = 4000
): {
  messages: Array<{ role: ContextMessage["role"]; content: string }>;
  saved_chars: number;
} {
  const seenSystemHashes = new Set<string>();
  const out: Array<{ role: ContextMessage["role"]; content: string }> = [];
  let savedChars = 0;

  for (const msg of messages) {
    const normalized = msg.content.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    savedChars += Math.max(0, msg.content.length - normalized.length);

    if (msg.role === "system") {
      const h = crypto.createHash("sha256").update(normalized).digest("hex");
      if (seenSystemHashes.has(h)) {
        savedChars += normalized.length;
        continue;
      }
      seenSystemHashes.add(h);
    }

    if (normalized.length > maxMessageChars) {
      const head = normalized.slice(0, maxMessageChars);
      const pointer = `\n...[truncated ${normalized.length - maxMessageChars} chars; full content in message ${msg.id}]`;
      savedChars += normalized.length - (head.length + pointer.length);
      out.push({ role: msg.role, content: `${head}${pointer}` });
    } else {
      out.push({ role: msg.role, content: normalized });
    }
  }

  return { messages: out, saved_chars: Math.max(0, savedChars) };
}

/**
 * Lexical progressive disclosure (L-004): extract targeted line-numbered
 * excerpts matching query terms rather than dumping full files.
 */
export function lexicalExcerpt(
  filePath: string,
  content: string,
  queryTerms: string[],
  contextLines = 2,
  maxExcerpts = 5
): string {
  const lines = content.split("\n");
  const lowerTerms = queryTerms
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2);

  if (lowerTerms.length === 0) {
    const preview = lines.slice(0, 40).join("\n");
    return `File: ${filePath} (lines 1-${Math.min(40, lines.length)})\n${preview}`;
  }

  const matchedRanges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    if (lowerTerms.some((term) => lower.includes(term))) {
      const start = Math.max(0, i - contextLines);
      const end = Math.min(lines.length - 1, i + contextLines);
      const prev = matchedRanges.at(-1);
      if (prev && start <= prev[1] + 1) {
        prev[1] = Math.max(prev[1], end);
      } else {
        matchedRanges.push([start, end]);
      }
      if (matchedRanges.length >= maxExcerpts) break;
    }
  }

  if (matchedRanges.length === 0) {
    return `File: ${filePath} (no lexical matches for: ${lowerTerms.join(", ")})`;
  }

  const snippets = matchedRanges.map(([s, e]) => {
    const numbered = lines
      .slice(s, e + 1)
      .map((l, idx) => `${s + idx + 1}: ${l}`)
      .join("\n");
    return `--- ${filePath}:${s + 1}-${e + 1} ---\n${numbered}`;
  });
  return snippets.join("\n");
}

/**
 * Inspectable context health signals (G-003, G-004).
 */
export function computeContextHealth(opts: {
  messages: Array<{ role: string; content: string }>;
  contextLimit?: number;
  summaryAgeTurns?: number;
  compactionsSinceCheckpoint?: number;
}): ContextHealthSignals {
  const budget = allocateTokenBudget(opts.contextLimit ?? 8192);
  const totalTokens = opts.messages.reduce(
    (sum, m) => sum + estimateTokenCount(m.content),
    0
  );
  const userPrompts = opts.messages
    .filter((m) => m.role === "user")
    .map((m) => m.content.trim().toLowerCase());
  const uniquePrompts = new Set(userPrompts).size;
  const repeatedRate =
    userPrompts.length > 1
      ? Number(((userPrompts.length - uniquePrompts) / userPrompts.length).toFixed(3))
      : 0;

  const utilization = Number(
    (totalTokens / budget.available_input_budget).toFixed(3)
  );

  return {
    total_tokens_estimated: totalTokens,
    context_limit: budget.context_limit,
    window_utilization: utilization,
    summary_age_turns: opts.summaryAgeTurns ?? opts.messages.length,
    compactions_since_checkpoint: opts.compactionsSinceCheckpoint ?? 0,
    repeated_question_rate: repeatedRate,
    needs_compaction: utilization >= 0.75,
  };
}

export interface CompactResult {
  summary_text: string;
  compacted_message_ids: string[];
  preserved_clauses_verified: boolean;
  missing_clauses: string[];
}

/**
 * Deterministic rolling structured compaction over redacted (`content_safe`) messages,
 * with provenance IDs and verbatim-preservation coverage checks.
 */
export function compactMessagesStructured(opts: {
  olderMessages: ContextMessage[];
  verbatimPreserve?: string[];
  previousSummary?: string | null;
}): CompactResult {
  const preserve = opts.verbatimPreserve ?? [];
  const lines: string[] = [];

  if (opts.previousSummary) {
    lines.push("Prior Summary:", opts.previousSummary.trim());
  }

  lines.push("Compacted Turns (provenance):");
  for (const m of opts.olderMessages) {
    const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 220);
    lines.push(`- [${m.id}] (${m.role}): ${snippet}`);
  }

  if (preserve.length > 0) {
    lines.push("Preserved Verbatim Constraints & Criteria:");
    for (const clause of preserve) {
      lines.push(`* ${clause}`);
    }
  }

  const summaryText = lines.join("\n");
  const missing = preserve.filter((c) => !summaryText.includes(c));

  return {
    summary_text: summaryText,
    compacted_message_ids: opts.olderMessages.map((m) => m.id),
    preserved_clauses_verified: missing.length === 0,
    missing_clauses: missing,
  };
}

/**
 * Build a provider-neutral Continuation Context Pack (G-002, G-011).
 */
export function buildContinuationPack(opts: {
  task_id: string;
  goal: string;
  constraints?: string[];
  decisions?: string[];
  rejected_approaches?: string[];
  completed_work?: string[];
  pending_work?: string[];
  artefacts?: Array<{ path: string; sha256: string; summary?: string }>;
  acceptance_criteria?: string[];
  active_policy_ref: string;
  next_safe_action: string;
}): ContinuationContextPack {
  return ContinuationContextPackSchema.parse({
    pack_version: "1.0",
    task_id: opts.task_id,
    created_at: new Date().toISOString(),
    goal: opts.goal,
    constraints: opts.constraints ?? [],
    decisions: opts.decisions ?? [],
    rejected_approaches: opts.rejected_approaches ?? [],
    completed_work: opts.completed_work ?? [],
    pending_work: opts.pending_work ?? [],
    artefacts: opts.artefacts ?? [],
    acceptance_criteria: opts.acceptance_criteria ?? [],
    active_policy_ref: opts.active_policy_ref,
    next_safe_action: opts.next_safe_action,
  });
}
