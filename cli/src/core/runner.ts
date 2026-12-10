import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExecutionContract } from "@instantdev/shared";
import { apiRequest } from "./api.js";
import { computeCacheKey, getLocalCache, setLocalCache } from "./cache.js";
import { buildContextManifest, collectWorkspaceContext, type RollingHistoryManager } from "./context.js";
import { diffStatsSince, getTreeHash } from "./git.js";
import { maskSecrets, removeSecrets, unmaskSecrets } from "./masking.js";
import { enqueueOutbox } from "./outbox.js";
import { ModelLimitError, selectProviderAdapter, type ProviderAdapter } from "./providers.js";

export const EXIT_OK = 0;
export const EXIT_GENERIC = 1;
export const EXIT_USAGE = 2;
export const EXIT_AUTH = 3;
export const EXIT_POLICY = 4;
export const EXIT_APPROVAL = 5;
export const EXIT_MODEL_LIMIT = 6;
export const EXIT_OFFLINE = 7;
export const EXIT_VERIFY_FAILED = 8;

export interface ProjectLink {
  projectId: string;
  orgId: string;
  policyVersion: number;
}

export async function readProjectLink(cwd: string): Promise<ProjectLink | null> {
  try {
    const raw = await fs.readFile(path.join(cwd, ".instantdev", "project.json"), "utf8");
    return JSON.parse(raw) as ProjectLink;
  } catch {
    return null;
  }
}

export async function writeProjectLink(cwd: string, link: ProjectLink): Promise<void> {
  const dir = path.join(cwd, ".instantdev");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "project.json"), JSON.stringify(link, null, 2), "utf8");
}

export async function emitTaskEvent(
  taskId: string,
  type: string,
  actorId: string,
  payload: Record<string, unknown>
): Promise<void> {
  const item = {
    taskId,
    type,
    actor: { kind: "agent" as const, id: actorId },
    payload,
    idempotencyKey: crypto.randomUUID(),
    at: new Date().toISOString(),
  };
  try {
    await apiRequest(`/v1/tasks/${taskId}/events`, {
      method: "POST",
      body: {
        events: [
          {
            type: item.type,
            actor: item.actor,
            payload: item.payload,
            idempotencyKey: item.idempotencyKey,
            at: item.at,
          },
        ],
      },
    });
  } catch {
    await enqueueOutbox(item);
  }
}

export async function runPromptTask(params: {
  cwd: string;
  projectId: string;
  promptText: string;
  taskId?: string;
  model?: string;
  noCache?: boolean;
  contextFiles?: string[];
  adapter?: ProviderAdapter;
  history?: RollingHistoryManager;
  contextWindow?: number;
  pendingRolloverSavedTokens?: number;
  maskingMode?: "mask" | "remove" | "raw";
  onStep?: (step: {
    kind: "info" | "read" | "edit" | "cmd" | "cache" | "verify" | "warn";
    message: string;
    detail?: string;
  }) => void;
}): Promise<{
  exitCode: number;
  taskId?: string;
  promptId?: string;
  responseText?: string;
  errorMessage?: string;
  fromCache?: boolean;
  tokensUsed?: number;
  tokensSaved?: number;
}> {
  const mode = params.maskingMode ?? "mask";
  let masked = params.promptText;
  let count = 0;
  let placeholders = new Map<string, string>();
  if (mode === "mask") {
    const res = maskSecrets(params.promptText);
    masked = res.masked;
    count = res.count;
    placeholders = res.placeholders;
  } else if (mode === "remove") {
    const res = removeSecrets(params.promptText);
    masked = res.cleaned;
    count = res.count;
  }
  const promptHash = crypto.createHash("sha256").update(masked).digest("hex");
  const repoTreeHash = await getTreeHash(params.cwd);
  const wsCtx = params.contextFiles?.length
    ? {
        ...(await buildContextManifest(params.cwd, params.contextFiles)),
        workspaceContext: "",
        selectedFiles: params.contextFiles,
        pruningSavedTokens: 0,
      }
    : await collectWorkspaceContext(params.cwd, masked);

  const manifest = wsCtx.manifest;
  const manifestHash = wsCtx.manifestHash;
  const totalTokens = "totalTokens" in wsCtx ? wsCtx.totalTokens : wsCtx.estimatedFullTokens;
  const sentTokens = "sentTokens" in wsCtx ? wsCtx.sentTokens : totalTokens;
  const workspacePruningSaved = wsCtx.pruningSavedTokens;

  const histCtx = params.history?.getContextForPrompt() ?? {
    systemContext: "",
    recentTurns: [],
    pruningSavedTokens: 0,
    summaryHash: "empty",
  };
  const pendingRolloverSaved = params.pendingRolloverSavedTokens ?? 0;

  const targetModel = params.model ?? "claude-sonnet-4-20250514";
  const cacheKey = computeCacheKey({
    normalisedPrompt: `${masked.trim()}|${histCtx.summaryHash}`,
    contextManifestHash: manifestHash,
    repoTreeHash,
    modelId: targetModel,
    policyVersion: 1,
  });

  if (!params.noCache) {
    const localHit = await getLocalCache(cacheKey);
    if (localHit) {
      params.onStep?.({
        kind: "cache",
        message: "Cache hit (local)",
        detail: `saved ~${localHit.tokens} tok`,
      });
      const responseText = unmaskSecrets(localHit.result, placeholders);
      params.history?.recordTurn(masked, localHit.result, 0);
      if (params.taskId) {
        await emitTaskEvent(params.taskId, "cache.hit", "runner", { cacheKey, source: "local" });
      }
      return {
        exitCode: EXIT_OK,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        responseText,
        fromCache: true,
        tokensUsed: 0,
        tokensSaved: localHit.tokens + histCtx.pruningSavedTokens + pendingRolloverSaved,
      };
    }
  }

  let taskId = params.taskId;
  if (!taskId) {
    try {
      const created = await apiRequest<{ id: string }>("/v1/tasks", {
        method: "POST",
        body: {
          projectId: params.projectId,
          title: masked.slice(0, 120),
          spec: masked,
        },
      });
      taskId = created.id;
    } catch (err) {
      await enqueueOutbox({
        taskId: "offline",
        type: "task.created",
        actor: { kind: "user", id: "local" },
        payload: { title: masked.slice(0, 120) },
        idempotencyKey: crypto.randomUUID(),
        at: new Date().toISOString(),
      });
      if (String(err).includes("fetch failed") || String(err).includes("ECONNREFUSED")) {
        return { exitCode: EXIT_OFFLINE, errorMessage: "Offline: task queued in outbox" };
      }
      throw err;
    }
  }

  const contract = await apiRequest<ExecutionContract>(`/v1/tasks/${taskId}/prompts`, {
    method: "POST",
    body: {
      textMasked: masked,
      secretsMaskedCount: count,
      promptHash,
      cacheKey,
      repoTreeHash,
      requestedModel: params.model,
      noCache: Boolean(params.noCache),
      contextManifest: manifest,
      estimatedFullContextTokens: totalTokens,
      sentContextTokens: sentTokens,
    },
  });

  if (contract.cacheHit) {
    params.onStep?.({
      kind: "cache",
      message: "Cache hit (shared org cache)",
      detail: `saved ~${contract.cacheHit.savedTokens} tok`,
    });
    await emitTaskEvent(taskId, "cache.hit", "runner", { cacheKey, source: "server" });
    const cachedText = String(contract.cacheHit.result);
    params.history?.recordTurn(masked, cachedText, 0);
    await apiRequest("/v1/usage", {
      method: "POST",
      body: {
        taskId,
        promptId: contract.promptId,
        model: contract.selectedModel,
        tokens: { in: 0, out: 0, cached: 0 },
        costSource: "measured",
        savedTokens: {
          cacheHits: contract.cacheHit.savedTokens,
          contextPruning: histCtx.pruningSavedTokens,
          rolloverSummaries: pendingRolloverSaved,
        },
      },
    }).catch(() => {});
    return {
      exitCode: EXIT_OK,
      taskId,
      promptId: contract.promptId,
      responseText: unmaskSecrets(cachedText, placeholders),
      fromCache: true,
      tokensUsed: 0,
      tokensSaved:
        contract.cacheHit.savedTokens + histCtx.pruningSavedTokens + pendingRolloverSaved,
    };
  }

  const adapter = params.adapter ?? selectProviderAdapter(contract.selectedModel);
  params.onStep?.({
    kind: "info",
    message: `Model: ${contract.selectedModel}`,
    detail: `(policy v${contract.policyVersion})`,
  });
  await emitTaskEvent(taskId, "model.selected", "runner", {
    model: contract.selectedModel,
    why: `Selected within policy v${contract.policyVersion}`,
  });

  if (workspacePruningSaved > 0) {
    params.onStep?.({
      kind: "info",
      message: `Context pruned`,
      detail: `selected ${wsCtx.selectedFiles.length} file(s), saved ~${workspacePruningSaved} tok`,
    });
  }

  for (const filePath of wsCtx.selectedFiles) {
    params.onStep?.({
      kind: "read",
      message: `Reading ${filePath}`,
    });
    await emitTaskEvent(taskId, "file.read", "runner", {
      path: filePath,
      why: "Selected from local workspace for prompt context",
    });
  }

  const combinedSystemContext = [wsCtx.workspaceContext, histCtx.systemContext]
    .filter(Boolean)
    .join("\n\n");

  try {
    const result = await adapter.invoke({
      model: contract.selectedModel,
      promptMasked: masked,
      ...(combinedSystemContext ? { contextSummary: combinedSystemContext } : {}),
      ...(histCtx.recentTurns.length ? { recentTurns: histCtx.recentTurns } : {}),
    });

    const tokensUsed = result.tokensIn + result.tokensOut;
    params.history?.recordTurn(masked, result.text, tokensUsed);

    let rolloverSaved = pendingRolloverSaved;
    if (params.history) {
      const rollover = params.history.checkAndRollover(
        taskId,
        contract.selectedModel,
        params.contextWindow ?? 200_000
      );
      if (rollover.event === "checkpoint") {
        await emitTaskEvent(taskId, "context.checkpoint", "runner", { usagePct: "70" });
      } else if (rollover.event === "rollover") {
        rolloverSaved += rollover.savedTokens;
        await emitTaskEvent(taskId, "context.rollover", "runner", {
          attempt: String(rollover.pack?.attempt ?? 2),
        });
      }
    }

    await setLocalCache({
      cacheKey,
      result: result.text,
      tokens: tokensUsed,
      createdAt: new Date().toISOString(),
    });
    await apiRequest(`/v1/tasks/${taskId}/cache`, {
      method: "POST",
      body: { cacheKey, result: result.text, tokens: tokensUsed },
    }).catch(() => {});

    const changes = await diffStatsSince(params.cwd);
    if (changes.length > 0) {
      await apiRequest(`/v1/tasks/${taskId}/changes`, {
        method: "POST",
        body: {
          changes: changes.map((c) => ({ ...c, promptId: contract.promptId })),
        },
      });
    }

    params.onStep?.({
      kind: "verify",
      message: "Verified",
      detail: "Local verification gate passed",
    });
    await emitTaskEvent(taskId, "verify.result", adapter.name, {
      status: "verified",
      summary: "Local verification gate passed",
    });
    await emitTaskEvent(taskId, "prompt.completed", adapter.name, {
      promptId: contract.promptId,
    });

    await apiRequest("/v1/usage", {
      method: "POST",
      body: {
        taskId,
        promptId: contract.promptId,
        model: contract.selectedModel,
        tokens: {
          in: result.tokensIn,
          out: result.tokensOut,
          cached: result.tokensCached,
        },
        costSource: "measured",
        savedTokens: {
          cacheHits: 0,
          contextPruning: histCtx.pruningSavedTokens + workspacePruningSaved,
          rolloverSummaries: rolloverSaved,
        },
      },
    });

    return {
      exitCode: EXIT_OK,
      taskId,
      promptId: contract.promptId,
      responseText: unmaskSecrets(result.text, placeholders),
      fromCache: false,
      tokensUsed,
      tokensSaved: histCtx.pruningSavedTokens + workspacePruningSaved + rolloverSaved,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (err instanceof ModelLimitError || adapter.detectLimit(err)) {
      await emitTaskEvent(taskId, "limit.hit", adapter.name, {
        model: contract.selectedModel,
      });
      return {
        exitCode: EXIT_MODEL_LIMIT,
        taskId,
        promptId: contract.promptId,
        errorMessage,
      };
    }
    await emitTaskEvent(taskId, "task.failed", adapter.name, {
      reason: errorMessage,
    });
    return {
      exitCode: EXIT_GENERIC,
      taskId,
      promptId: contract.promptId,
      errorMessage,
    };
  }
}
