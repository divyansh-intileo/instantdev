import fs from "node:fs";
import path from "node:path";
import { scanText } from "@aigov/governance";
import {
  ContinuationContextPackSchema,
  type ContinuationContextPack,
} from "@aigov/schemas";

export interface AgentCapabilities {
  tool: "cursor" | "antigravity";
  adapter_version: string;
  supports_pack_handoff: boolean;
}

/**
 * Separate AgentAdapter interface (F-001): coding agents are NOT model APIs.
 * Exchanges Continuation Context Packs cleanly and NEVER reads or copies
 * tool session, OAuth, or credential storage (C-008, G-011).
 */
export interface AgentAdapter {
  readonly capabilities: AgentCapabilities;
  exportContinuationPack(
    pack: ContinuationContextPack,
    workspaceDir: string
  ): Promise<{ handoff_file: string }>;
  importContinuationPack(handoffFile: string): Promise<ContinuationContextPack>;
}

abstract class BasePackAgentAdapter implements AgentAdapter {
  abstract readonly capabilities: AgentCapabilities;

  async exportContinuationPack(
    pack: ContinuationContextPack,
    workspaceDir: string
  ): Promise<{ handoff_file: string }> {
    const validated = ContinuationContextPackSchema.parse(pack);
    const serialized = JSON.stringify(validated, null, 2);
    const dlp = scanText(serialized);
    if (dlp.highest_action === "block") {
      throw new Error(
        `Refusing to export Continuation Pack to ${this.capabilities.tool}: secret material detected.`
      );
    }

    const dir = path.join(workspaceDir, ".aigov", "handoffs");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
      dir,
      `${this.capabilities.tool}-${validated.task_id}.pack.json`
    );
    fs.writeFileSync(file, serialized, "utf8");
    return { handoff_file: file };
  }

  async importContinuationPack(
    handoffFile: string
  ): Promise<ContinuationContextPack> {
    const raw = fs.readFileSync(handoffFile, "utf8");
    const dlp = scanText(raw);
    if (dlp.highest_action === "block") {
      throw new Error(
        `Refusing to import Continuation Pack from ${this.capabilities.tool}: secret material detected.`
      );
    }
    return ContinuationContextPackSchema.parse(JSON.parse(raw));
  }
}

export class CursorAgentAdapter extends BasePackAgentAdapter {
  readonly capabilities: AgentCapabilities = {
    tool: "cursor",
    adapter_version: "0.1.0",
    supports_pack_handoff: true,
  };
}

export class AntigravityAgentAdapter extends BasePackAgentAdapter {
  readonly capabilities: AgentCapabilities = {
    tool: "antigravity",
    adapter_version: "0.1.0",
    supports_pack_handoff: true,
  };
}
