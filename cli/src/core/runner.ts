import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExecutionContract } from "@instantdev/shared";
import { apiRequest } from "./api.js";
import { AgentBudgetError, type AgentUsage } from "./agent/loop.js";
import { runToolTask } from "./agent/task.js";
import { classifyRisk, waitForApprovalDecision } from "./approvals.js";
import { getInstantDevHome } from "./auth.js";
import { computeCacheKey, getLocalCache, setLocalCache } from "./cache.js";
import { buildContextManifest, collectWorkspaceContext, type RollingHistoryManager } from "./context.js";
import { parseAgentActions, STRUCTURED_ACTION_INSTRUCTION } from "./edits.js";
import {
  commitWithPromptTrailer,
  createTaskWorktree,
  diffPatchByFile,
  diffStatsSince,
  getHeadCommit,
  getTreeHash,
  isGitRepo,
  isWorkingTreeDirty,
} from "./git.js";
import { applyStructuredEdits } from "./guardrails.js";
import { maskSecrets, removeSecrets, unmaskSecrets } from "./masking.js";
import { registerDaemonLease, unregisterDaemonLease } from "./daemon.js";
import { enqueueOutbox } from "./outbox.js";
import { ModelLimitError, selectProviderAdapter, type ProviderAdapter } from "./providers.js";
import { detectVerificationCommand, runVerification } from "./verifier.js";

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
  payload: Record<string, unknown>,
  signal?: AbortSignal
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
      ...(signal ? { signal } : {}),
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
  worktreeDir?: string;
  model?: string;
  autoRoute?: boolean;
  noCache?: boolean;
  agent?: { signal: AbortSignal; verificationImage?: string };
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
  onApprovalPrompt?: (question: string, signal: AbortSignal) => Promise<boolean>;
}): Promise<{
  exitCode: number;
  taskId?: string;
  worktreeDir?: string;
  branch?: string;
  promptId?: string;
  selectedModel?: string;
  responseText?: string;
  errorMessage?: string;
  fromCache?: boolean;
  tokensUsed?: number;
  tokensSaved?: number;
}> {
  const agent = params.agent;
  if (agent && (params.taskId || params.worktreeDir || params.contextFiles?.length)) {
    throw new Error("Agent mode starts a new Git task and discovers context in its worktree.");
  }
  const controller = new AbortController();
  const agentSignal = agent
    ? AbortSignal.any([agent.signal, controller.signal, AbortSignal.timeout(10 * 60_000)])
    : undefined;
  const noCache = Boolean(agent || params.noCache);
  agentSignal?.throwIfAborted();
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
  const wsCtx = agent
    ? { manifest: [], manifestHash: "agent-context", estimatedFullTokens: 0, sentTokens: 0,
        workspaceContext: "", selectedFiles: [], pruningSavedTokens: 0 }
    : params.contextFiles?.length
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

  if (!noCache) {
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
  let activeWorktreeDir = params.worktreeDir;
  let activeBranch: string | undefined;
  const inGitRepo = await isGitRepo(params.cwd);

  if (agent && !inGitRepo) {
    return { exitCode: EXIT_GENERIC, errorMessage: "Agent mode requires a Git checkout." };
  }
  if (!taskId) {
    let baseCommit: string | undefined;
    if (inGitRepo) {
      if (await isWorkingTreeDirty(params.cwd)) {
        params.onStep?.({
          kind: "warn",
          message: "Dirty working tree detected",
          detail: "Isolating task in a clean worktree from HEAD",
        });
      }
      baseCommit = await getHeadCommit(params.cwd);
    }

    try {
      const created = await apiRequest<{ id: string }>("/v1/tasks", {
        method: "POST",
        ...(agentSignal ? { signal: agentSignal } : {}),
        body: {
          projectId: params.projectId,
          title: masked.slice(0, 120),
          spec: masked,
          ...(baseCommit ? { baseCommit } : {}),
        },
      });
      taskId = created.id;

      if (!agent && inGitRepo && !activeWorktreeDir) {
        const wtPath = path.join(getInstantDevHome(), "worktrees", taskId);
        const wt = await createTaskWorktree(params.cwd, taskId, masked, wtPath).catch(() => null);
        if (wt) {
          activeWorktreeDir = wt.worktreeDir;
          activeBranch = wt.branch;
          params.onStep?.({
            kind: "info",
            message: "Worktree ready",
            detail: wt.branch,
          });
        }
      }
    } catch (err) {
      agentSignal?.throwIfAborted();
      await enqueueOutbox({
        taskId: "offline",
        type: "task.created",
        actor: { kind: "user", id: "local" },
        payload: {
          projectId: params.projectId,
          title: masked.slice(0, 120),
          spec: masked,
        },
        idempotencyKey: crypto.randomUUID(),
        at: new Date().toISOString(),
      });
      if (String(err).includes("fetch failed") || String(err).includes("ECONNREFUSED")) {
        return { exitCode: EXIT_OFFLINE, errorMessage: "Offline: task queued in outbox" };
      }
      throw err;
    }
  }

  let leaseFence: number | undefined;
  const sendHeartbeat = async () => {
    if (agentSignal?.aborted) return;
    try {
      const hb = await apiRequest<{ fence: number; status: string }>(`/v1/tasks/${taskId}/lease/heartbeat`, {
        method: "POST",
        body: { ...(leaseFence !== undefined ? { fence: leaseFence } : {}), ttlSeconds: 45 },
        ...(agentSignal ? { signal: AbortSignal.any([agentSignal, AbortSignal.timeout(8_000)]) } : {}),
      });
      leaseFence = hb.fence;
      if (agent && ["cancelled", "paused"].includes(hb.status)) {
        controller.abort(new Error(`Task was ${hb.status} on the server.`));
      }
      if (!agent) await registerDaemonLease(taskId!, hb.fence).catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (agent) controller.abort(new Error("Could not obtain or renew the task lease."));
      if (msg.includes("409") || msg.includes("fenced")) {
        params.onStep?.({
          kind: "warn",
          message: "Runner lease fenced out by another session",
        });
      } else if (msg.includes("fetch failed") || msg.includes("ECONNREFUSED")) {
        params.onStep?.({
          kind: "warn",
          message: "Offline: lease heartbeat missed (events queued in outbox)",
        });
      }
    }
  };
  await sendHeartbeat();
  let heartbeat: Promise<void> | undefined;
  const heartbeatTimer = setInterval(() => {
    if (!heartbeat) heartbeat = sendHeartbeat().finally(() => { heartbeat = undefined; });
  }, 15_000);
  heartbeatTimer.unref();

  try {
  agentSignal?.throwIfAborted();
  const workDir = activeWorktreeDir ?? params.cwd;

  const contract = await apiRequest<ExecutionContract>(`/v1/tasks/${taskId}/prompts`, {
    method: "POST",
    ...(agentSignal ? { signal: agentSignal } : {}),
    body: {
      textMasked: masked,
      secretsMaskedCount: count,
      promptHash,
      cacheKey,
      repoTreeHash,
      requestedModel: params.model,
      autoRoute: Boolean(params.autoRoute),
      noCache,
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

  let rolloverSaved = pendingRolloverSaved;
  let activeHistCtx = histCtx;

  if (params.model && contract.selectedModel !== params.model && params.history) {
    const roll = params.history.rolloverForModelSwitch(taskId, contract.selectedModel);
    rolloverSaved += roll.savedTokens;
    activeHistCtx = params.history.getContextForPrompt();
    params.onStep?.({
      kind: "info",
      message: `Auto-switched model → ${contract.selectedModel}`,
      detail: contract.routingReason ?? "Matched org routing policy",
    });
    await emitTaskEvent(taskId, "model.switched", "router", {
      toModel: contract.selectedModel,
      reason: contract.routingReason ?? "Prompt-based policy routing",
    }, agentSignal ? AbortSignal.any([agentSignal, AbortSignal.timeout(5000)]) : undefined);
  } else {
    params.onStep?.({
      kind: "info",
      message: `Model: ${contract.selectedModel}`,
      detail: contract.routingReason ?? `(policy v${contract.policyVersion})`,
    });
    await emitTaskEvent(taskId, "model.selected", "runner", {
      model: contract.selectedModel,
      why: contract.routingReason ?? `Selected within policy v${contract.policyVersion}`,
    }, agentSignal ? AbortSignal.any([agentSignal, AbortSignal.timeout(5000)]) : undefined);
  }

  const adapter = params.adapter ?? selectProviderAdapter(contract.selectedModel);

  if (agent && agentSignal) {
    const usage: AgentUsage = { in: 0, out: 0, cached: 0 };
    const send = (type: string, payload: Record<string, unknown>) =>
      emitTaskEvent(taskId, type, adapter.name, payload, AbortSignal.timeout(5000));
    try {
      if (!adapter.turn) throw new Error("Agent mode requires a tool-capable Claude model.");
      if (contract.cacheHit) throw new Error("Agent mode requires a fresh execution contract.");
      agentSignal.throwIfAborted();
      const wtPath = path.join(getInstantDevHome(), "worktrees", taskId);
      const wt = await createTaskWorktree(params.cwd, taskId, masked, wtPath, { disableHooks: true });
      activeWorktreeDir = wt.worktreeDir;
      activeBranch = wt.branch;
      params.onStep?.({ kind: "info", message: "Worktree ready", detail: wt.branch });
      const outcome = await runToolTask({
        adapter: { turn: adapter.turn.bind(adapter) },
        contract,
        root: wt.worktreeDir,
        prompt: masked,
        history: [activeHistCtx.systemContext, ...activeHistCtx.recentTurns.map(
          (turn) => `User: ${turn.user}\nAssistant: ${turn.assistant}`
        )].filter(Boolean).join("\n\n"),
        usage,
        signal: agentSignal,
        ...(agent.verificationImage ? { image: agent.verificationImage } : {}),
        step: (kind, message) => params.onStep?.({ kind, message }),
        event: send,
        ...(params.onApprovalPrompt ? { requestApproval: params.onApprovalPrompt } : {}),
      });

      agentSignal.throwIfAborted();
      if (outcome.changed) {
        const changes = await diffStatsSince(wt.worktreeDir);
        const patches = await diffPatchByFile(wt.worktreeDir);
        await apiRequest(`/v1/tasks/${taskId}/changes`, {
          method: "POST",
          signal: agentSignal,
          body: {
            changes: changes.map((change) => ({
              ...change,
              promptId: contract.promptId,
              ...(patches.has(change.path) ? { diffRef: patches.get(change.path) } : {}),
            })),
          },
        });
        agentSignal.throwIfAborted();
        if (outcome.status === "verified") {
          await commitWithPromptTrailer(wt.worktreeDir, masked, contract.promptId, { disableHooks: true });
        }
      }
      await send("verify.result", { status: outcome.status, summary: outcome.summary });
      await send("prompt.completed", { promptId: contract.promptId });
      const tokensUsed = usage.in + usage.out + usage.cached;
      params.history?.recordTurn(masked, outcome.text, tokensUsed);
      params.onStep?.({ kind: outcome.status === "verified" ? "verify" : "warn", message: outcome.summary });
      return {
        exitCode: outcome.status === "verified" ? EXIT_OK : EXIT_VERIFY_FAILED,
        taskId,
        promptId: contract.promptId,
        selectedModel: contract.selectedModel,
        worktreeDir: wt.worktreeDir,
        branch: wt.branch,
        responseText: outcome.text,
        tokensUsed,
      };
    } catch (err) {
      const errorMessage = maskSecrets(err instanceof Error ? err.message : String(err)).masked;
      const cancelled = agent.signal.aborted || String(agentSignal.reason).includes("Task was cancelled");
      const modelLimit = !agentSignal.aborted && (err instanceof ModelLimitError || adapter.detectLimit(err));
      if (cancelled) await send("task.cancelled", { reason: errorMessage });
      else if (modelLimit) await send("limit.hit", { model: contract.selectedModel });
      else if (!agentSignal.aborted || agentSignal.reason?.name === "TimeoutError") {
        await send("verify.result", { status: err instanceof AgentBudgetError ? "blocked" : "failed", summary: errorMessage });
      }
      return {
        exitCode: cancelled ? 130 : modelLimit ? EXIT_MODEL_LIMIT : EXIT_GENERIC,
        errorMessage,
        taskId,
        promptId: contract.promptId,
        ...(activeWorktreeDir ? { worktreeDir: activeWorktreeDir } : {}),
        ...(activeBranch ? { branch: activeBranch } : {}),
      };
    } finally {
      if (usage.in + usage.out + usage.cached > 0) {
        await apiRequest("/v1/usage", {
          method: "POST",
          signal: AbortSignal.timeout(5000),
          body: { taskId, promptId: contract.promptId, model: contract.selectedModel, tokens: usage },
        }).catch(() => {});
      }
    }
  }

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

  const combinedSystemContext = [
    wsCtx.workspaceContext,
    activeHistCtx.systemContext,
    inGitRepo || wsCtx.selectedFiles.length > 0 ? STRUCTURED_ACTION_INSTRUCTION : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  try {
    const result = await adapter.invoke({
      model: contract.selectedModel,
      promptMasked: masked,
      ...(combinedSystemContext ? { contextSummary: combinedSystemContext } : {}),
      ...(activeHistCtx.recentTurns.length ? { recentTurns: activeHistCtx.recentTurns } : {}),
    });

    const tokensUsed = result.tokensIn + result.tokensOut;
    const parsedActions = parseAgentActions(result.text);
    const editsToApply = result.proposedEdits?.length
      ? result.proposedEdits
      : parsedActions.edits;
    const commandsToRun = result.proposedCommands?.length
      ? result.proposedCommands
      : parsedActions.commands;

    const riskFindings = classifyRisk(
      editsToApply,
      commandsToRun,
      contract.requireApprovalFor
    );
    for (const finding of riskFindings) {
      params.onStep?.({
        kind: "warn",
        message: `Approval required (${finding.risk})`,
        detail: finding.action,
      });
      await emitTaskEvent(taskId, "approval.requested", "policy", {
        action: finding.action,
        risk: finding.risk,
        why: "Policy requires human approval for this action",
      });
      const decision = await waitForApprovalDecision({
        taskId,
        promptId: contract.promptId,
        finding,
        ...(params.onApprovalPrompt ? { promptTerminal: params.onApprovalPrompt } : {}),
      });
      await emitTaskEvent(taskId, "approval.decided", "user", {
        decision: decision.approved ? "approved" : "rejected",
        decidedVia: decision.decidedVia,
      });
      if (!decision.approved) {
        return {
          exitCode: EXIT_APPROVAL,
          taskId,
          ...(activeWorktreeDir ? { worktreeDir: activeWorktreeDir } : {}),
          ...(activeBranch ? { branch: activeBranch } : {}),
          promptId: contract.promptId,
          errorMessage: `Action rejected or expired (${finding.risk}: ${finding.action})`,
        };
      }
      params.onStep?.({
        kind: "info",
        message: `Approved via ${decision.decidedVia}`,
        detail: finding.action,
      });
    }

    if (editsToApply.length > 0) {
      const editResult = await applyStructuredEdits(
        workDir,
        editsToApply.map((e) => ({
          ...e,
          ...(e.content !== undefined
            ? { content: unmaskSecrets(e.content, placeholders) }
            : {}),
        })),
        {
          writePathAllowlist: contract.writePathAllowlist,
          writePathDenylist: contract.writePathDenylist,
        }
      );

      for (const p of editResult.applied) {
        params.onStep?.({ kind: "edit", message: `Edited ${p}` });
        await emitTaskEvent(taskId, "file.edited", adapter.name, { path: p });
      }
      for (const b of editResult.blocked) {
        params.onStep?.({
          kind: "warn",
          message: `Blocked write (policy): ${b.path}`,
          detail: b.reason,
        });
      }
    }

    const displayText = parsedActions.cleanText || result.text;
    params.history?.recordTurn(masked, displayText, tokensUsed);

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
      result: displayText,
      tokens: tokensUsed,
      createdAt: new Date().toISOString(),
    });
    await apiRequest(`/v1/tasks/${taskId}/cache`, {
      method: "POST",
      body: { cacheKey, result: displayText, tokens: tokensUsed },
    }).catch(() => {});

    const changes = await diffStatsSince(workDir);
    if (changes.length > 0) {
      const patches = await diffPatchByFile(workDir);
      await apiRequest(`/v1/tasks/${taskId}/changes`, {
        method: "POST",
        body: {
          changes: changes.map((c) => ({
            ...c,
            promptId: contract.promptId,
            ...(patches.get(c.path) ? { diffRef: patches.get(c.path) } : {}),
          })),
        },
      });
      const commitSha = await commitWithPromptTrailer(workDir, masked, contract.promptId).catch(
        () => null
      );
      if (commitSha) {
        params.onStep?.({
          kind: "cmd",
          message: `Committed on task branch (${commitSha.slice(0, 7)})`,
          detail: `InstantDev-Prompt: ${contract.promptId}`,
        });
      }
    }

    let totalTokensUsed = tokensUsed;
    let verifyPassed = true;
    let verifySummary = "Read-only response (no workspace edits)";

    if (editsToApply.length > 0 || commandsToRun.length > 0) {
      const verifyCmd = await detectVerificationCommand(workDir, commandsToRun);
      if (verifyCmd) {
        let attempt = 0;
        const maxRepairs = 2;
        while (true) {
          params.onStep?.({ kind: "cmd", message: `Running verification`, detail: verifyCmd });
          await emitTaskEvent(taskId, "test.started", "verifier", { command: verifyCmd });
          const vRes = await runVerification(workDir, verifyCmd);
          await emitTaskEvent(taskId, "test.finished", "verifier", {
            passed: vRes.passed ? "1" : "0",
            failed: vRes.passed ? "0" : "1",
            exitCode: vRes.exitCode,
          });

          if (vRes.passed) {
            verifyPassed = true;
            verifySummary = `Verification passed (${verifyCmd} in ${vRes.durationMs}ms)`;
            break;
          }

          if (attempt >= maxRepairs) {
            verifyPassed = false;
            verifySummary = `Verification failed (${verifyCmd}, exit ${vRes.exitCode}) after ${maxRepairs} repair attempts`;
            break;
          }

          attempt += 1;
          params.onStep?.({
            kind: "warn",
            message: `Verification failed — repair attempt ${attempt}/${maxRepairs}`,
            detail: `exit ${vRes.exitCode}`,
          });

          const repairPrompt = [
            `The verification command \`${verifyCmd}\` failed (exit ${vRes.exitCode}).`,
            `Fix the issue using an \`\`\`instantdev-actions block. Failure output:`,
            vRes.outputMasked,
          ].join("\n\n");

          const repairResult = await adapter.invoke({
            model: contract.selectedModel,
            promptMasked: repairPrompt,
            ...(combinedSystemContext ? { contextSummary: combinedSystemContext } : {}),
          });
          totalTokensUsed += repairResult.tokensIn + repairResult.tokensOut;
          const repairActions = parseAgentActions(repairResult.text);
          if (repairActions.edits.length === 0) {
            verifyPassed = false;
            verifySummary = `Verification failed (${verifyCmd}); repair produced no edits`;
            break;
          }
          const repairRisks = classifyRisk(
            repairActions.edits,
            repairActions.commands,
            contract.requireApprovalFor
          );
          if (repairRisks.length > 0) {
            verifyPassed = false;
            verifySummary = `Repair blocked: requires approval (${repairRisks[0]!.risk})`;
            break;
          }
          const appliedRepair = await applyStructuredEdits(workDir, repairActions.edits, {
            writePathAllowlist: contract.writePathAllowlist,
            writePathDenylist: contract.writePathDenylist,
          });
          for (const p of appliedRepair.applied) {
            params.onStep?.({ kind: "edit", message: `Repair edited ${p}` });
            await emitTaskEvent(taskId, "file.edited", adapter.name, { path: p });
          }
        }
      } else {
        verifySummary = "Edits applied (no automated test runner found in workspace)";
      }
    }

    if (verifyPassed) {
      params.onStep?.({
        kind: "verify",
        message: "Verified",
        detail: verifySummary,
      });
      await emitTaskEvent(taskId, "verify.result", "verifier", {
        status: "verified",
        summary: verifySummary,
      });
    } else {
      params.onStep?.({
        kind: "warn",
        message: "Verification failed",
        detail: verifySummary,
      });
      await emitTaskEvent(taskId, "verify.result", "verifier", {
        status: "failed",
        summary: verifySummary,
      });
    }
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
      exitCode: verifyPassed ? EXIT_OK : EXIT_VERIFY_FAILED,
      taskId,
      ...(activeWorktreeDir ? { worktreeDir: activeWorktreeDir } : {}),
      ...(activeBranch ? { branch: activeBranch } : {}),
      promptId: contract.promptId,
      selectedModel: contract.selectedModel,
      ...(verifyPassed
        ? { responseText: unmaskSecrets(displayText, placeholders) }
        : { errorMessage: verifySummary }),
      fromCache: false,
      tokensUsed: totalTokensUsed,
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
  } finally {
    clearInterval(heartbeatTimer);
    if (agent) await heartbeat;
    else await unregisterDaemonLease(taskId).catch(() => {});
    if (leaseFence !== undefined || !agent) {
      await apiRequest(`/v1/tasks/${taskId}/lease/release`, {
        method: "POST",
        body: { ...(leaseFence !== undefined ? { fence: leaseFence } : {}) },
        ...(agent ? { signal: AbortSignal.timeout(5000) } : {}),
      }).catch(() => {});
    }
  }
}
