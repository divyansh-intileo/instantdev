import os from "node:os";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { apiRequest } from "./api.js";
import { clearTokens, loadConfig, loadTokens, saveConfig, saveTokens } from "./auth.js";
import { confirmSecretHandling, connectProviderInteractive, printProviderStatus } from "./connect.js";
import { RollingHistoryManager } from "./context.js";
import { rollbackPromptCommit } from "./git.js";
import { generateAndSaveTaskPlan } from "./planner.js";
import { discoverProviderModels } from "./providers.js";
import {
  emitTaskEvent,
  EXIT_MODEL_LIMIT,
  readProjectLink,
  runPromptTask,
  writeProjectLink,
} from "./runner.js";
import { c, printBanner, printResponseCard, printStep, startSpinner } from "./ui.js";

export type ReplCommand =
  | { kind: "empty" }
  | { kind: "exit" }
  | { kind: "slash"; cmd: string; args: string[] }
  | { kind: "prompt"; text: string };

export function parseReplLine(line: string): ReplCommand {
  const trimmed = line.trim();
  if (!trimmed) return { kind: "empty" };
  if (trimmed === "/exit" || trimmed === "/quit" || trimmed === "exit" || trimmed === "quit") {
    return { kind: "exit" };
  }
  if (trimmed.startsWith("/")) {
    const parts = trimmed.slice(1).split(/\s+/);
    const cmd = (parts[0] ?? "").toLowerCase();
    return { kind: "slash", cmd, args: parts.slice(1) };
  }
  return { kind: "prompt", text: trimmed };
}

function printReplHelp(): void {
  console.log(`
Interactive InstantDev CLI
Type any prompt directly to run it on the linked repo (context & memory persist across prompts and /model switches):
  /help                 Show this help
  /new                  Start a new task & clear session context
  /plan <request>       Generate TaskSpecification & WorkPackages for approval
  /login                Authenticate this device via browser approval
  /whoami               Show current user, org, and device
  /init [projectName]   Link current directory to an InstantDev project
  /connect [provider]   Connect claude, antigravity, or local LLM (or 'status')
  /model [modelId]      List models or switch model (carries context forward)
  /policy allow <model> Allow a model (or gemini-* / local-*) in org policy
  /tasks                List recent tasks
  /changes <taskId>     Show file changes grouped by prompt
  /rollback <promptId>  Revert commit for a prompt on the task branch
  /approve <id>         Approve a pending approval request
  /reject <id>          Reject a pending approval request
  /usage [taskId]       Show usage & cost summary
  /logout               Clear local credentials
  /exit                 Exit interactive CLI
`);
}

async function runDeviceLoginFlow(): Promise<void> {
  const dc = await apiRequest<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    expiresIn: number;
    interval: number;
  }>("/v1/auth/device/code", {
    method: "POST",
    auth: false,
    body: { clientId: "cli", deviceName: os.hostname(), os: process.platform },
  });
  console.log(`Open ${dc.verificationUri}?code=${dc.userCode}`);
  console.log(`Device code: ${dc.userCode}`);

  const deadline = Date.now() + dc.expiresIn * 1000;
  let intervalMs = dc.interval * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try {
      const tok = await apiRequest<{
        accessToken: string;
        refreshToken: string;
        deviceId: string;
        user: { id: string; email: string; name: string; orgId: string; role: string };
      }>("/v1/auth/device/token", {
        method: "POST",
        auth: false,
        body: { clientId: "cli", deviceCode: dc.deviceCode },
      });
      await saveTokens(tok);
      const cfg = await loadConfig();
      await saveConfig({ ...cfg, deviceId: tok.deviceId, orgId: tok.user.orgId });
      console.log(`Logged in as ${tok.user.email} (role: ${tok.user.role})`);
      return;
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code === "slow_down") intervalMs += 5000;
      else if (code === "authorization_pending") continue;
      else {
        console.error(`Login failed: ${(err as Error).message}`);
        return;
      }
    }
  }
  console.error("Device login timed out.");
}

const SLASH_COMMANDS = [
  "/help",
  "/new",
  "/plan",
  "/login",
  "/logout",
  "/whoami",
  "/init",
  "/connect",
  "/model",
  "/policy",
  "/tasks",
  "/changes",
  "/rollback",
  "/approve",
  "/reject",
  "/usage",
  "/exit",
];

function slashCompleter(line: string): [string[], string] {
  if (!line.startsWith("/")) return [[], line];
  const hits = SLASH_COMMANDS.filter((cmd) => cmd.startsWith(line));
  return [hits.length ? hits : SLASH_COMMANDS, line];
}

export async function startInteractiveShell(opts: { model?: string } = {}): Promise<void> {
  const cfg = await loadConfig();
  let activeModel = opts.model ?? cfg.defaultModel;
  let autoRoute = false;
  let sessionTaskId: string | undefined;
  let sessionWorktreeDir: string | undefined;
  let history = new RollingHistoryManager(4);
  let pendingRolloverSavedTokens = 0;

  const rl = readline.createInterface({
    input,
    output,
    terminal: true,
    completer: slashCompleter,
  });

  const initTokens = await loadTokens();
  const initLink = await readProjectLink(process.cwd());
  printBanner({
    userLabel: initTokens ? c.green(initTokens.user.email) : c.yellow("not logged in"),
    model: activeModel,
    projectLabel: initLink
      ? `${c.green("✓")} linked (${initLink.projectId.slice(-8)})`
      : c.yellow("✗ not linked (run /init)"),
  });

  try {
    while (true) {
      const tokens = await loadTokens();
      const who = tokens ? c.green(tokens.user.email.split("@")[0] ?? tokens.user.email) : c.yellow("guest");
      const line = await rl.question(`\n${c.indigo("❯")} ${c.bold("instantdev")} ${c.dim(`[${who} · ${activeModel}]`)} `);
      const parsed = parseReplLine(line);

      if (parsed.kind === "empty") continue;
      if (parsed.kind === "exit") {
        console.log("Bye.");
        break;
      }

      try {
        if (parsed.kind === "slash") {
          switch (parsed.cmd) {
            case "help":
              printReplHelp();
              break;
            case "new":
              sessionTaskId = undefined;
              sessionWorktreeDir = undefined;
              history = new RollingHistoryManager(4);
              pendingRolloverSavedTokens = 0;
              console.log("Started a fresh task session.");
              break;
            case "plan": {
              if (!tokens) {
                console.log("Not logged in. Run /login first.");
                break;
              }
              const link = await readProjectLink(process.cwd());
              if (!link) {
                console.log("Repo not linked. Run /init first.");
                break;
              }
              const reqText = parsed.args.join(" ").trim();
              if (!reqText) {
                console.log("Usage: /plan <natural language request>");
                break;
              }
              const planSpinner = startSpinner(`Generating plan (${activeModel})`);
              try {
                const { taskId, plan } = await generateAndSaveTaskPlan({
                  cwd: process.cwd(),
                  projectId: link.projectId,
                  requestText: reqText,
                  model: activeModel,
                  ...(sessionTaskId ? { taskId: sessionTaskId } : {}),
                });
                planSpinner.stop();
                sessionTaskId = taskId;
                console.log(c.indigo(`\n◆ Plan for task ${taskId.slice(-8)}`));
                console.log(plan.summary);
                for (const wp of plan.workPackages) {
                  console.log(`  • ${c.cyan(wp.id)} [${wp.ownerRole}] ${wp.title}`);
                }
                const ans = (await rl.question(c.bold("Approve this plan? (Y/n): "))).trim().toLowerCase();
                const decision = ans === "n" || ans === "no" ? "rejected" : "approved";
                await apiRequest(`/v1/tasks/${taskId}/plan/approve`, {
                  method: "POST",
                  body: { decision },
                });
                console.log(
                  decision === "approved"
                    ? c.green("✓ Plan approved — type prompts to execute.")
                    : c.yellow("Plan rejected.")
                );
              } finally {
                planSpinner.stop();
              }
              break;
            }
            case "login":
              await runDeviceLoginFlow();
              break;
            case "logout":
              await clearTokens();
              console.log("Logged out.");
              break;
            case "whoami":
              if (!tokens) console.log("Not logged in. Run /login");
              else console.log(`${tokens.user.email} (role: ${tokens.user.role}, device: ${tokens.deviceId})`);
              break;
            case "init": {
              if (!tokens) {
                console.log("Not logged in. Run /login first.");
                break;
              }
              const teams = await apiRequest<{ teams: Array<{ id: string }> }>("/v1/teams");
              const teamId = teams.teams[0]?.id;
              if (!teamId) {
                console.log("No team found.");
                break;
              }
              const created = await apiRequest<{ id: string }>("/v1/projects", {
                method: "POST",
                body: { name: parsed.args[0] ?? "repo-project", teamId },
              });
              await writeProjectLink(process.cwd(), {
                projectId: created.id,
                orgId: tokens.user.orgId,
                policyVersion: 1,
              });
              console.log(`Linked repo to project ${created.id}`);
              break;
            }
            case "connect": {
              if (parsed.args[0] === "status") {
                await printProviderStatus();
              } else {
                const nextModel = await connectProviderInteractive(parsed.args[0], rl);
                if (nextModel) {
                  if (sessionTaskId && nextModel !== activeModel) {
                    const roll = history.rolloverForModelSwitch(sessionTaskId, nextModel);
                    pendingRolloverSavedTokens += roll.savedTokens;
                    await emitTaskEvent(sessionTaskId, "model.switched", "user", {
                      toModel: nextModel,
                      reason: "Interactive /connect switch",
                    });
                  }
                  activeModel = nextModel;
                }
              }
              break;
            }
            case "model":
              if (parsed.args[0] === "auto") {
                autoRoute = true;
                console.log(c.green("✓ Enabled policy-based auto model routing (/model <id> to pin)"));
              } else if (parsed.args[0]) {
                autoRoute = false;
                const nextModel = parsed.args[0];
                if (sessionTaskId && nextModel !== activeModel) {
                  const roll = history.rolloverForModelSwitch(sessionTaskId, nextModel);
                  pendingRolloverSavedTokens += roll.savedTokens;
                  await emitTaskEvent(sessionTaskId, "model.switched", "user", {
                    toModel: nextModel,
                    reason: "Interactive /model switch",
                  });
                  console.log(
                    `Switched model to ${nextModel} (context carried over; saved ~${roll.savedTokens} tokens)`
                  );
                } else {
                  console.log(`Switched session model to ${nextModel}`);
                }
                activeModel = nextModel;
              } else {
                const res = await apiRequest<{ models: Array<{ model: string; provider: string }> }>("/v1/models");
                console.log("Policy-registered models:");
                for (const m of res.models) {
                  console.log(`  - ${m.model} (${m.provider})${m.model === activeModel ? " [active]" : ""}`);
                }
                const live = await discoverProviderModels();
                if (live.gemini.length) {
                  console.log("Gemini models (from your API key):");
                  for (const m of live.gemini) console.log(`  - ${m}`);
                }
                if (live.claude.length) {
                  console.log("Claude models (connected):");
                  for (const m of live.claude) console.log(`  - ${m}`);
                }
                if (live.local.length) {
                  console.log("Local LLM models (running locally):");
                  for (const m of live.local) console.log(`  - ${m}`);
                }
              }
              break;
            case "policy": {
              if (parsed.args[0] === "allow" && parsed.args[1]) {
                const modelToAllow = parsed.args[1];
                const cur = await apiRequest<{ policies: Array<{ rules?: { allowedModels?: string[] } }> }>("/v1/policies");
                const currentRules = cur.policies[0]?.rules ?? {};
                const allowed = Array.from(
                  new Set([...(currentRules.allowedModels ?? []), modelToAllow])
                );
                await apiRequest("/v1/policies", {
                  method: "PUT",
                  body: {
                    scope: "org",
                    rules: {
                      ...currentRules,
                      allowedModels: allowed,
                    },
                  },
                });
                console.log(`Policy updated: allowedModels now includes '${modelToAllow}'`);
              } else {
                console.log("Usage: /policy allow <modelId|gemini-*|local-*>");
              }
              break;
            }
            case "tasks": {
              const res = await apiRequest<{ tasks: Array<{ id: string; title: string; status: string }> }>("/v1/tasks");
              for (const t of res.tasks) {
                console.log(`${t.id}  [${t.status}]  ${t.title}`);
              }
              break;
            }
            case "changes": {
              const taskId = parsed.args[0] ?? sessionTaskId;
              if (!taskId) {
                console.log("Usage: /changes <taskId>");
                break;
              }
              const res = await apiRequest(`/v1/tasks/${taskId}/changes?groupBy=prompt`);
              console.log(JSON.stringify(res, null, 2));
              break;
            }
            case "rollback": {
              const promptId = parsed.args[0];
              if (!promptId || !sessionTaskId) {
                console.log("Usage: /rollback <promptId> (inside an active task session)");
                break;
              }
              const gitRes = await rollbackPromptCommit(sessionWorktreeDir ?? process.cwd(), promptId);
              if (!gitRes.ok) {
                console.error(c.red(`✗ ${gitRes.error}`));
                break;
              }
              await apiRequest(`/v1/tasks/${sessionTaskId}/prompts/${promptId}/rollback`, {
                method: "POST",
              });
              console.log(c.green(`✓ Rolled back prompt ${promptId} (reverted ${gitRes.revertedCommit?.slice(0, 7)})`));
              break;
            }
            case "approve":
            case "reject": {
              const approvalId = parsed.args[0];
              if (!approvalId) {
                console.log(`Usage: /${parsed.cmd} <approvalId>`);
                break;
              }
              const res = await apiRequest(`/v1/approvals/${approvalId}/decide`, {
                method: "POST",
                body: {
                  decision: parsed.cmd === "reject" ? "rejected" : "approved",
                  decidedVia: "cli",
                },
              });
              console.log(JSON.stringify(res));
              break;
            }
            case "usage": {
              const taskId = parsed.args[0] ?? sessionTaskId;
              const res = await apiRequest(taskId ? `/v1/usage/tasks/${taskId}` : "/v1/usage");
              console.log(JSON.stringify(res, null, 2));
              break;
            }
            default:
              console.log(`Unknown command: /${parsed.cmd}. Type /help for commands.`);
          }
          continue;
        }

        // Direct prompt execution
        if (!tokens) {
          console.log("Not logged in. Run /login first.");
          continue;
        }
        const link = await readProjectLink(process.cwd());
        if (!link) {
          console.log("Repo not linked. Run /init first.");
          continue;
        }

        const maskingMode = await confirmSecretHandling(parsed.text, rl);
        if (maskingMode === "cancel") {
          console.log("Prompt cancelled.");
          continue;
        }

        const startedAt = Date.now();
        let spinner = startSpinner(`Preparing context (${activeModel})`);
        let res: Awaited<ReturnType<typeof runPromptTask>>;
        const onStep = (step: {
          kind: "info" | "read" | "edit" | "cmd" | "cache" | "verify" | "warn";
          message: string;
          detail?: string;
        }) => {
          spinner.stop();
          printStep(step.kind, step.message, step.detail);
          if (step.kind === "read" || step.kind === "info") {
            spinner = startSpinner(`Thinking (${activeModel})`);
          }
        };
        const onApprovalPrompt = async (question: string, signal: AbortSignal) => {
          spinner.stop();
          const ans = await rl.question(c.yellow(`⚠ ${question}`), { signal }).catch(() => "n");
          spinner = startSpinner(`Resuming (${activeModel})`);
          return ans.trim().toLowerCase() === "y" || ans.trim().toLowerCase() === "yes";
        };
        try {
          res = await runPromptTask({
            cwd: process.cwd(),
            projectId: link.projectId,
            promptText: parsed.text,
            ...(sessionTaskId ? { taskId: sessionTaskId } : {}),
            ...(sessionWorktreeDir ? { worktreeDir: sessionWorktreeDir } : {}),
            model: activeModel,
            autoRoute,
            history,
            pendingRolloverSavedTokens,
            maskingMode,
            onStep,
            onApprovalPrompt,
          });
        } finally {
          spinner.stop();
        }
        if (res.taskId) sessionTaskId = res.taskId;
        if (res.worktreeDir) sessionWorktreeDir = res.worktreeDir;
        pendingRolloverSavedTokens = 0;

        if (res.exitCode === EXIT_MODEL_LIMIT) {
          console.error(c.yellow(`⚠ Model limit reached on ${activeModel}: ${res.errorMessage ?? ""}`));
          const fallback = (
            await rl.question(
              c.bold("Authorise fallback model (e.g. gemini-2.5-flash, local-llama3) or Enter to skip: ")
            )
          ).trim();
          if (fallback && sessionTaskId) {
            const roll = history.rolloverForModelSwitch(sessionTaskId, fallback);
            await emitTaskEvent(sessionTaskId, "model.switched", "user", {
              toModel: fallback,
              reason: "Human-authorised fallback after model limit",
            });
            activeModel = fallback;
            const retrySpinner = startSpinner(`Retrying on ${activeModel}`);
            try {
              res = await runPromptTask({
                cwd: process.cwd(),
                projectId: link.projectId,
                promptText: parsed.text,
                taskId: sessionTaskId,
                model: activeModel,
                history,
                pendingRolloverSavedTokens: roll.savedTokens,
                maskingMode,
              });
            } finally {
              retrySpinner.stop();
            }
          }
        }

        if (res.selectedModel) activeModel = res.selectedModel;
        if (res.responseText) {
          printResponseCard({
            model: res.selectedModel ?? activeModel,
            text: res.responseText,
            ...(res.taskId ? { taskId: res.taskId } : {}),
            exitCode: res.exitCode,
            durationMs: Date.now() - startedAt,
            ...(res.fromCache !== undefined ? { fromCache: res.fromCache } : {}),
            ...(res.tokensUsed !== undefined ? { tokensUsed: res.tokensUsed } : {}),
            ...(res.tokensSaved !== undefined ? { tokensSaved: res.tokensSaved } : {}),
          });
        } else if (res.errorMessage && res.exitCode !== EXIT_MODEL_LIMIT) {
          console.error(c.red(`✗ Error: ${res.errorMessage}`));
        }
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    rl.close();
  }
}
