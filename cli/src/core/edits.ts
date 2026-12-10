import type { ProposedEdit } from "./guardrails.js";

export interface ParsedAgentActions {
  edits: ProposedEdit[];
  commands: string[];
  cleanText: string;
}

export function parseAgentActions(responseText: string): ParsedAgentActions {
  const edits: ProposedEdit[] = [];
  const commands: string[] = [];

  const actionBlockRe = /```instantdev-actions\s*\n([\s\S]*?)```/g;
  const cleanText = responseText
    .replace(actionBlockRe, (_full, jsonBody: string) => {
      try {
        const parsed = JSON.parse(jsonBody) as {
          edits?: Array<{ path?: string; content?: string; delete?: boolean }>;
          commands?: string[];
        };
        if (Array.isArray(parsed.edits)) {
          for (const e of parsed.edits) {
            if (typeof e.path === "string" && e.path.trim()) {
              edits.push({
                path: e.path.trim(),
                ...(typeof e.content === "string" ? { content: e.content } : {}),
                ...(e.delete ? { delete: true } : {}),
              });
            }
          }
        }
        if (Array.isArray(parsed.commands)) {
          for (const cmd of parsed.commands) {
            if (typeof cmd === "string" && cmd.trim()) {
              commands.push(cmd.trim());
            }
          }
        }
      } catch {
        // Ignore malformed JSON action block
      }
      return "";
    })
    .trim();

  return { edits, commands, cleanText: cleanText || responseText };
}

export const STRUCTURED_ACTION_INSTRUCTION = [
  "If the user asks you to create, edit, or delete files in the workspace, include a single fenced block at the end of your response:",
  "```instantdev-actions",
  '{"edits":[{"path":"relative/path.ts","content":"full file content"}],"commands":["optional test command"]}',
  "```",
  "Only include edits when file changes are actually requested. Never use absolute paths or '..'.",
].join("\n");
