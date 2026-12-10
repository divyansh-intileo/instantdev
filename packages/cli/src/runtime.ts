import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AntigravityAgentAdapter,
  CursorAgentAdapter,
} from "@aigov/adapters-agent";
import {
  AnthropicAdapter,
  ADAPTER_VERSION as ANTHROPIC_ADAPTER_VERSION,
} from "@aigov/adapters-anthropic";
import {
  OpenAICompatibleAdapter,
  ADAPTER_VERSION as OPENAI_ADAPTER_VERSION,
} from "@aigov/adapters-openai";
import {
  AuditLog,
  LocalStore,
  buildContinuationPack,
  compactMessagesStructured,
  computeContextHealth,
  type CompactResult,
  type ContextHealthSignals,
} from "@aigov/core";
import { evaluateRequest, scanText } from "@aigov/governance";
import {
  parseModelTarget,
  PolicyRulesSchema,
  type ContinuationContextPack,
  type PolicyRules,
  type ResourceRecord,
} from "@aigov/schemas";
import { KeyringVault, type SecretVault } from "@aigov/vault";

export interface RuntimeConfig {
  homeDir: string;
  centralUrl: string;
  defaultModel?: string;
}

export interface AskResult {
  session_id: string;
  task_id: string;
  attempt_id: string;
  provider: string;
  model: string;
  content: string;
  input_tokens: number;
  output_tokens: number;
  token_source: "provider_reported" | "estimated";
  findings: string[];
}

export function resolveAigovHome(): string {
  return process.env["AIGOV_HOME"] || path.join(os.homedir(), ".aigov");
}

export class AigovRuntime {
  readonly homeDir: string;
  readonly store: LocalStore;
  readonly audit: AuditLog;
  readonly vault: SecretVault;
  readonly configPath: string;
  private readonly openai = new OpenAICompatibleAdapter();
  private readonly anthropic = new AnthropicAdapter();

  constructor(options: { homeDir?: string; vault?: SecretVault } = {}) {
    this.homeDir = options.homeDir ?? resolveAigovHome();
    fs.mkdirSync(this.homeDir, { recursive: true });
    this.configPath = path.join(this.homeDir, "config.json");
    this.store = new LocalStore(path.join(this.homeDir, "aigov.sqlite"));
    this.audit = new AuditLog(path.join(this.homeDir, "audit.jsonl"));
    this.vault = options.vault ?? new KeyringVault();
  }

  close(): void {
    this.store.close();
  }

  initConfig(centralUrl = "https://app.instantdev.example"): RuntimeConfig {
    const cfg: RuntimeConfig = {
      homeDir: this.homeDir,
      centralUrl,
    };
    fs.writeFileSync(this.configPath, JSON.stringify(cfg, null, 2), "utf8");
    this.audit.append({
      event_type: "policy.changed",
      actor: "local-user",
      source: "aigov init",
      payload: { initialized: true },
    });
    return cfg;
  }

  getConfig(): RuntimeConfig {
    if (!fs.existsSync(this.configPath)) {
      return {
        homeDir: this.homeDir,
        centralUrl: process.env["AIGOV_CENTRAL_URL"] || "https://app.instantdev.example",
      };
    }
    return JSON.parse(fs.readFileSync(this.configPath, "utf8")) as RuntimeConfig;
  }

  getEffectivePolicy(): PolicyRules {
    const cached = this.store.getCachedPolicyBundle();
    if (cached) {
      return cached.payload.rules;
    }
    return PolicyRulesSchema.parse({});
  }

  async addLocalResource(opts: {
    alias: string;
    provider?: string;
    endpoint: string;
    model: string;
    apiKey?: string;
  }): Promise<ResourceRecord> {
    const resource: ResourceRecord = {
      resource_id: `res_${crypto.randomUUID()}`,
      alias: opts.alias,
      kind: "local_llm",
      provider: opts.provider ?? "ollama",
      adapter_name: "@aigov/adapters-openai",
      adapter_version: OPENAI_ADAPTER_VERSION,
      account_alias: null,
      scope: "personal",
      approval_state: "approved",
      allowed_data_classes: [
        "public",
        "internal",
        "personal",
        "confidential",
        "financial",
        "restricted",
      ],
      models: [{ name: opts.model }],
    };
    this.store.upsertResource(resource, opts.endpoint);
    if (opts.apiKey) {
      await this.vault.setSecret(`resource:${resource.alias}`, opts.apiKey);
    }
    return resource;
  }

  async addClaudeResource(opts: {
    alias: string;
    apiKey: string;
    model?: string;
    accountAlias?: string;
    baseUrl?: string;
  }): Promise<ResourceRecord> {
    const resource: ResourceRecord = {
      resource_id: `res_${crypto.randomUUID()}`,
      alias: opts.alias,
      kind: "cloud_model",
      provider: "anthropic",
      adapter_name: "@aigov/adapters-anthropic",
      adapter_version: ANTHROPIC_ADAPTER_VERSION,
      account_alias: opts.accountAlias ?? "personal",
      scope: "personal",
      approval_state: "approved",
      allowed_data_classes: ["public", "internal"],
      models: [{ name: opts.model ?? "claude-3-7-sonnet" }],
    };
    this.store.upsertResource(resource, opts.baseUrl);
    await this.vault.setSecret(`resource:${resource.alias}`, opts.apiKey);
    return resource;
  }

  async addAgentResource(opts: {
    tool: "antigravity" | "cursor";
    alias?: string;
    workspaceDir?: string;
  }): Promise<ResourceRecord> {
    const adapter =
      opts.tool === "antigravity"
        ? new AntigravityAgentAdapter()
        : new CursorAgentAdapter();
    const alias = opts.alias ?? opts.tool;
    const resource: ResourceRecord = {
      resource_id: `res_${crypto.randomUUID()}`,
      alias,
      kind: "coding_agent",
      provider: opts.tool,
      adapter_name: "@aigov/adapters-agent",
      adapter_version: adapter.capabilities.adapter_version,
      account_alias: null,
      scope: "personal",
      approval_state: "approved",
      allowed_data_classes: ["public", "internal"],
      models: [{ name: `${opts.tool}-pack-handoff` }],
    };
    this.store.upsertResource(resource, opts.workspaceDir ?? process.cwd());
    return resource;
  }

  async exportAgentHandoff(opts: {
    tool: "antigravity" | "cursor";
    sessionId: string;
    workspaceDir?: string;
  }): Promise<{ handoff_file: string }> {
    const adapter =
      opts.tool === "antigravity"
        ? new AntigravityAgentAdapter()
        : new CursorAgentAdapter();
    const pack = this.buildSessionContinuationPack(opts.sessionId);
    const dir = opts.workspaceDir ?? process.cwd();
    const res = await adapter.exportContinuationPack(pack, dir);
    this.audit.append({
      event_type: "model.switch",
      actor: "local-user",
      source: "agent-handoff",
      task_id: pack.task_id,
      session_id: opts.sessionId,
      provider_version: `@aigov/adapters-agent@${adapter.capabilities.adapter_version}`,
      payload: {
        to: opts.tool,
        handoff_file: res.handoff_file,
      },
    });
    return res;
  }

  async importAgentHandoff(
    tool: "antigravity" | "cursor",
    handoffFile: string
  ) {
    const adapter =
      tool === "antigravity"
        ? new AntigravityAgentAdapter()
        : new CursorAgentAdapter();
    return adapter.importContinuationPack(handoffFile);
  }

  async removeResource(alias: string): Promise<boolean> {
    await this.vault.deleteSecret(`resource:${alias}`);
    return this.store.removeResource(alias);
  }

  async executeAsk(opts: {
    prompt: string;
    target: string;
    sessionId?: string;
    onToken?: (token: string) => void;
  }): Promise<AskResult> {
    const { provider, model } = parseModelTarget(opts.target);
    const entry = this.store.getResourceByAliasOrProvider(provider);
    if (!entry) {
      throw new Error(
        `No registered resource found for "${provider}". Run "aigov resource add" first.`
      );
    }

    const session = opts.sessionId
      ? this.store.getSession(opts.sessionId)
      : this.store.createTaskAndSession(opts.prompt.slice(0, 60), opts.target);
    if (!session) {
      throw new Error(`Session "${opts.sessionId}" not found.`);
    }

    const dlp = scanText(opts.prompt);
    const policy = this.getEffectivePolicy();
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const dailyUsed = this.store.getDailyTokenTotal(todayPrefix);
    const bundle = this.store.getCachedPolicyBundle();

    const decision = evaluateRequest({
      resource: entry.resource,
      dlp,
      policy,
      bundle,
      dailyTokensUsed: dailyUsed,
    });

    const findingNames = dlp.findings.map((f) => f.category);

    this.audit.append({
      event_type: "request.evaluated",
      actor: "local-user",
      source: "cli",
      task_id: session.task_id,
      session_id: session.id,
      provider_version: `${entry.resource.adapter_name}@${entry.resource.adapter_version}`,
      payload: {
        target: opts.target,
        allowed: decision.allowed,
        reasons: decision.reasons,
      },
      findings: findingNames,
    });

    if (!decision.allowed) {
      throw new Error(`Governance blocked request: ${decision.reasons.join("; ")}`);
    }

    this.store.appendMessage({
      session_id: session.id,
      role: "user",
      model_id: null,
      data_class: dlp.data_class,
      content_safe: dlp.redacted_text,
      content_local: dlp.redacted_text === opts.prompt ? null : opts.prompt,
    });

    const messages = this.store.assembleMessagesForTarget(
      session.id,
      entry.resource.kind
    );
    const apiKey = await this.vault.getSecret(`resource:${entry.resource.alias}`);
    const attemptId = `att_${crypto.randomUUID()}`;

    const result =
      entry.resource.provider === "anthropic"
        ? await this.anthropic.streamChat({
            ...(entry.endpointLocal ? { baseUrl: entry.endpointLocal } : {}),
            model,
            messages,
            apiKey: apiKey ?? "",
            ...(opts.onToken ? { onToken: opts.onToken } : {}),
          })
        : await this.openai.streamChat({
            baseUrl: entry.endpointLocal ?? "http://127.0.0.1:11434",
            model,
            messages,
            apiKey,
            ...(opts.onToken ? { onToken: opts.onToken } : {}),
          });

    // Scan output before storing
    const outScan = scanText(result.content);
    const safeReply =
      outScan.findings.length > 0 ? outScan.redacted_text : result.content;
    if (outScan.findings.length > 0) {
      this.audit.append({
        event_type: "output.flagged",
        actor: entry.resource.provider,
        source: "output-scanner",
        task_id: session.task_id,
        session_id: session.id,
        attempt_id: attemptId,
        provider_version: `${result.adapter_name}@${result.adapter_version}`,
        payload: { finding_count: outScan.findings.length },
        findings: outScan.findings.map((f) => f.category),
      });
    }

    this.store.appendMessage({
      session_id: session.id,
      role: "assistant",
      model_id: opts.target,
      data_class: outScan.data_class,
      content_safe: safeReply,
      content_local: null,
    });

    this.store.recordUsage({
      usage_id: `usg_${crypto.randomUUID()}`,
      timestamp: new Date().toISOString(),
      task_id: session.task_id,
      session_id: session.id,
      attempt_id: attemptId,
      provider: entry.resource.provider,
      model,
      account_alias: entry.resource.account_alias,
      input_tokens: result.input_tokens,
      cached_input_tokens: 0,
      output_tokens: result.output_tokens,
      token_source: result.token_source,
      cost_usd: null,
      cost_source: "unavailable",
      duration_ms: result.duration_ms,
    });

    return {
      session_id: session.id,
      task_id: session.task_id,
      attempt_id: attemptId,
      provider: entry.resource.provider,
      model,
      content: safeReply,
      input_tokens: result.input_tokens,
      output_tokens: result.output_tokens,
      token_source: result.token_source,
      findings: findingNames,
    };
  }

  getContextHealth(sessionId: string): ContextHealthSignals {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    const assembled = this.store.assembleMessagesForTarget(sessionId, "local_llm");
    const totalMsgs = this.store.getMessages(sessionId).length;
    return computeContextHealth({
      messages: assembled,
      summaryAgeTurns: Math.max(0, totalMsgs - session.last_compacted_seq),
      compactionsSinceCheckpoint: session.compaction_count,
    });
  }

  compactSession(
    sessionId: string,
    keepRecent = 2,
    verbatimPreserve: string[] = []
  ): CompactResult {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    const allMessages = this.store.getMessages(sessionId);
    const cutoff = Math.max(0, allMessages.length - keepRecent);
    if (cutoff <= session.last_compacted_seq) {
      return {
        summary_text: session.rolling_summary ?? "",
        compacted_message_ids: [],
        preserved_clauses_verified: true,
        missing_clauses: [],
      };
    }

    // Compaction runs strictly on already-redacted `content_safe` text
    const slice = allMessages.slice(session.last_compacted_seq, cutoff).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content_safe,
    }));

    const result = compactMessagesStructured({
      olderMessages: slice,
      verbatimPreserve,
      previousSummary: session.rolling_summary,
    });

    this.store.saveSessionCompaction(sessionId, result.summary_text, cutoff);
    return result;
  }

  buildSessionContinuationPack(
    sessionId: string,
    goalOverride?: string
  ): ContinuationContextPack {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session "${sessionId}" not found.`);
    const messages = this.store.getMessages(sessionId);
    const firstUser = messages.find((m) => m.role === "user")?.content_safe;
    const bundle = this.store.getCachedPolicyBundle();

    const pack = buildContinuationPack({
      task_id: session.task_id,
      goal: goalOverride ?? firstUser ?? "Continue governed session",
      completed_work: messages
        .filter((m) => m.role === "assistant")
        .slice(-3)
        .map((m) => m.content_safe.slice(0, 120)),
      pending_work: ["Continue from current checkpoint"],
      active_policy_ref: bundle?.policy_version ?? "local-default",
      next_safe_action: "Resume conversation on target model",
    });

    // Guard against any credential/secret entering the pack (G-011)
    const dlpCheck = scanText(JSON.stringify(pack));
    if (dlpCheck.highest_action === "block") {
      throw new Error("Continuation Pack blocked: secret material detected.");
    }
    return pack;
  }

  switchModel(opts: {
    sessionId: string;
    toTarget: string;
    reason?: string;
  }): { from: string | null; to: string; pack: ContinuationContextPack } {
    const session = this.store.getSession(opts.sessionId);
    if (!session) throw new Error(`Session "${opts.sessionId}" not found.`);

    const { provider } = parseModelTarget(opts.toTarget);
    const targetResource = this.store.getResourceByAliasOrProvider(provider);
    if (!targetResource) {
      throw new Error(`Target provider "${provider}" is not registered.`);
    }

    const fromTarget = session.active_model;
    const pack = this.buildSessionContinuationPack(opts.sessionId);
    this.store.updateSessionModel(opts.sessionId, opts.toTarget);

    this.audit.append({
      event_type: "model.switch",
      actor: "local-user",
      source: "cli",
      task_id: session.task_id,
      session_id: session.id,
      provider_version: `${targetResource.resource.adapter_name}@${targetResource.resource.adapter_version}`,
      payload: {
        from: fromTarget,
        to: opts.toTarget,
        reason: opts.reason ?? "explicit user switch",
      },
    });

    return { from: fromTarget, to: opts.toTarget, pack };
  }
}
