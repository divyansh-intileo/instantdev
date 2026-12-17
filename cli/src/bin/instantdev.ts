#!/usr/bin/env node
import { execFile } from "node:child_process";
import os from "node:os";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { promisify } from "node:util";
import { Command } from "commander";
import { apiRequest } from "../core/api.js";
import {
  clearTokens,
  loadConfig,
  loadTokens,
  saveConfig,
  saveTokens,
} from "../core/auth.js";
import { clearOutbox, replayOutbox } from "../core/outbox.js";
import { getDaemonStatus, runDaemonLoop, startDaemon, stopDaemon } from "../core/daemon.js";
import { pushBranch } from "../core/git.js";
import { confirmSecretHandling, connectProviderInteractive, printProviderStatus } from "../core/connect.js";
import { rollbackPromptCommit } from "../core/git.js";
import { generateAndSaveTaskPlan } from "../core/planner.js";
import { discoverProviderModels } from "../core/providers.js";
import { startInteractiveShell } from "../core/repl.js";
import { printStep } from "../core/ui.js";
import {
  EXIT_AUTH,
  EXIT_GENERIC,
  EXIT_OK,
  readProjectLink,
  runPromptTask,
  writeProjectLink,
} from "../core/runner.js";
import { subscribeChannel } from "../core/ws.js";

const execFileAsync = promisify(execFile);

const program = new Command();
program
  .name("instantdev")
  .description("InstantDev CLI & local governed runner")
  .version("0.1.0")
  .action(async () => {
    await startInteractiveShell();
  });

program
  .command("shell")
  .alias("chat")
  .description("Start interactive InstantDev CLI session")
  .option("--model <m>", "Initial model ID")
  .action(async (opts: { model?: string }) => {
    await startInteractiveShell(opts);
  });

program
  .command("login")
  .description("Authenticate CLI via OAuth 2.0 Device Flow")
  .action(async () => {
    const dc = await apiRequest<{
      deviceCode: string;
      userCode: string;
      verificationUri: string;
      expiresIn: number;
      interval: number;
    }>("/v1/auth/device/code", {
      method: "POST",
      auth: false,
      body: {
        clientId: "cli",
        deviceName: os.hostname(),
        os: process.platform,
      },
    });

    const authUrl = `${dc.verificationUri}?code=${dc.userCode}`;
    console.log(`Open ${authUrl}`);
    console.log(`Device code: ${dc.userCode}`);

    // Best-effort browser open; ignore failures on headless/SSH boxes
    const opener =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const openArgs = process.platform === "win32" ? ["/c", "start", "", authUrl] : [authUrl];
    execFile(opener, openArgs, () => {});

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
        process.exit(EXIT_OK);
      } catch (err: unknown) {
        const code = (err as { code?: string }).code;
        if (code === "slow_down") intervalMs += 5000;
        else if (code === "authorization_pending") continue;
        else {
          console.error(`Login failed: ${(err as Error).message}`);
          process.exit(EXIT_AUTH);
        }
      }
    }
    console.error("Device login timed out");
    process.exit(EXIT_AUTH);
  });

program
  .command("logout")
  .description("Clear local credentials")
  .action(async () => {
    await clearTokens();
    console.log("Logged out.");
  });

program
  .command("whoami")
  .description("Show current authenticated user and device")
  .action(async () => {
    const tokens = await loadTokens();
    if (!tokens) {
      console.error("Not logged in. Run: instantdev login");
      process.exit(EXIT_AUTH);
    }
    console.log(`${tokens.user.email} (role: ${tokens.user.role}, device: ${tokens.deviceId})`);
  });

program
  .command("doctor")
  .description("Check Node, Git, config, and API connectivity")
  .action(async () => {
    const gitVer = await execFileAsync("git", ["--version"]).then((r) => r.stdout.trim()).catch(() => "missing");
    const cfg = await loadConfig();
    console.log(`Node: ${process.version}`);
    console.log(`Git: ${gitVer}`);
    console.log(`API URL: ${cfg.apiUrl}`);
    const health = await fetch(`${cfg.apiUrl}/healthz`).then((r) => r.ok).catch(() => false);
    console.log(`Server reachable: ${health ? "yes" : "no"}`);
  });

program
  .command("init")
  .description("Link current repo to an InstantDev project")
  .option("--project <id>", "Existing project ID")
  .option("--name <name>", "New project name")
  .action(async (opts: { project?: string; name?: string }) => {
    const tokens = await loadTokens();
    if (!tokens) {
      console.error("Not logged in. Run: instantdev login");
      process.exit(EXIT_AUTH);
    }
    let projectId = opts.project;
    if (!projectId) {
      const teams = await apiRequest<{ teams: Array<{ id: string }> }>("/v1/teams");
      const teamId = teams.teams[0]?.id;
      if (!teamId) throw new Error("No team found");
      const created = await apiRequest<{ id: string }>("/v1/projects", {
        method: "POST",
        body: { name: opts.name ?? "repo-project", teamId },
      });
      projectId = created.id;
    }
    await writeProjectLink(process.cwd(), {
      projectId,
      orgId: tokens.user.orgId,
      policyVersion: 1,
    });
    console.log(`Linked repo to project ${projectId}`);
  });

program
  .command("plan <request>")
  .description("Generate TaskSpecification & WorkPackages for human approval")
  .option("--model <m>", "Model ID")
  .action(async (requestText: string, opts: { model?: string }) => {
    const link = await readProjectLink(process.cwd());
    if (!link) {
      console.error("Repo not linked. Run: instantdev init");
      process.exit(EXIT_GENERIC);
    }
    const cfg = await loadConfig();
    const { taskId, plan } = await generateAndSaveTaskPlan({
      cwd: process.cwd(),
      projectId: link.projectId,
      requestText,
      model: opts.model ?? cfg.defaultModel,
    });
    console.log(JSON.stringify({ taskId, plan }, null, 2));
  });

program
  .command("run <prompt>")
  .description("Run a governed prompt on the current repo")
  .option("--model <m>", "Model ID")
  .option("--no-cache", "Bypass response cache")
  .option("--detach", "Run in background")
  .option("--agent", "Use the iterative Claude coding agent in a task worktree")
  .option("--verification-image <image>", "Run agent verification in a trusted local Docker image")
  .action(async (prompt: string, opts: { model?: string; cache: boolean; detach?: boolean; agent?: boolean; verificationImage?: string }) => {
    if (opts.agent && opts.detach) throw new Error("Agent mode runs in the foreground.");
    if (opts.verificationImage && !opts.agent) throw new Error("--verification-image requires --agent.");
    const link = await readProjectLink(process.cwd());
    if (!link) {
      console.error("Repo not linked. Run: instantdev init");
      process.exit(EXIT_GENERIC);
    }
    const maskingMode = await confirmSecretHandling(prompt);
    if (maskingMode === "cancel") {
      console.log("Prompt cancelled.");
      process.exit(EXIT_OK);
    }
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort(new Error("Agent cancelled by Ctrl-C."));
    if (opts.agent) process.on("SIGINT", cancel);
    const res = await runPromptTask({
      cwd: process.cwd(),
      projectId: link.projectId,
      promptText: prompt,
      ...(opts.model ? { model: opts.model } : {}),
      noCache: !opts.cache,
      ...(opts.agent ? { agent: {
        signal: cancellation.signal,
        ...(opts.verificationImage ? { verificationImage: opts.verificationImage } : {}),
      } } : {}),
      maskingMode,
      onStep: (s) => printStep(s.kind, s.message, s.detail),
      ...(process.stdin.isTTY
        ? {
            onApprovalPrompt: async (question: string, signal: AbortSignal) => {
              const rl = readline.createInterface({ input, output, terminal: true });
              if (opts.agent) rl.on("SIGINT", cancel);
              try {
                const ans = await rl.question(`⚠ ${question}`, { signal }).catch(() => "n");
                return ans.trim().toLowerCase() === "y" || ans.trim().toLowerCase() === "yes";
              } finally {
                rl.close();
              }
            },
          }
        : {}),
    }).catch((err: unknown) => {
      if (cancellation.signal.aborted) {
        console.error("Agent cancelled.");
        process.exit(130);
      }
      throw err;
    }).finally(() => {
      if (opts.agent) process.off("SIGINT", cancel);
    });
    if (opts.agent && res.taskId) console.log(`Task: ${res.taskId}`);
    if (opts.agent && res.worktreeDir) console.log(`Task worktree: ${res.worktreeDir}`);
    if (res.responseText) console.log(res.responseText);
    if (res.errorMessage) console.error(`Error: ${res.errorMessage}`);
    process.exit(res.exitCode);
  });

const taskCmd = program.command("task").description("Manage tasks");
taskCmd.command("list").action(async () => {
  const res = await apiRequest<{ tasks: Array<{ id: string; title: string; status: string }> }>("/v1/tasks");
  for (const t of res.tasks) {
    console.log(`${t.id}  [${t.status}]  ${t.title}`);
  }
});
taskCmd.command("status <id>").action(async (id: string) => {
  const res = await apiRequest<{ task: { id: string; title: string; status: string; lastSeq: number } }>(`/v1/tasks/${id}`);
  console.log(JSON.stringify(res.task, null, 2));
});
taskCmd.command("attach <id>").action(async (id: string) => {
  console.log(`Attaching to task ${id}...`);
  await subscribeChannel(`task:${id}`, 0, (msg) => {
    if (msg.op === "event") {
      console.log(JSON.stringify(msg.event));
    }
  });
});
taskCmd.command("pause <id>").action(async (id: string) => {
  await apiRequest(`/v1/tasks/${id}/commands`, { method: "POST", body: { type: "pause", payload: {} } });
  console.log("Paused.");
});
taskCmd.command("resume <id>").action(async (id: string) => {
  await apiRequest(`/v1/tasks/${id}/commands`, { method: "POST", body: { type: "resume", payload: {} } });
  console.log("Resumed.");
});
taskCmd.command("cancel <id>").action(async (id: string) => {
  await apiRequest(`/v1/tasks/${id}/commands`, { method: "POST", body: { type: "cancel", payload: {} } });
  console.log("Cancelled.");
});

program
  .command("approve <approvalId>")
  .option("--reject", "Reject the approval")
  .action(async (approvalId: string, opts: { reject?: boolean }) => {
    const res = await apiRequest(`/v1/approvals/${approvalId}/decide`, {
      method: "POST",
      body: { decision: opts.reject ? "rejected" : "approved", decidedVia: "cli" },
    });
    console.log(JSON.stringify(res));
  });

program
  .command("changes <taskId>")
  .option("--by-prompt", "Group changes by prompt")
  .action(async (taskId: string, opts: { byPrompt?: boolean }) => {
    const res = await apiRequest(`/v1/tasks/${taskId}/changes${opts.byPrompt ? "?groupBy=prompt" : ""}`);
    console.log(JSON.stringify(res, null, 2));
  });

program
  .command("rollback <taskId> <promptId>")
  .description("Roll back a specific prompt commit on the task branch")
  .action(async (taskId: string, promptId: string) => {
    const gitRes = await rollbackPromptCommit(process.cwd(), promptId);
    if (!gitRes.ok) {
      console.error(gitRes.error);
      process.exit(EXIT_GENERIC);
    }
    await apiRequest(`/v1/tasks/${taskId}/prompts/${promptId}/rollback`, { method: "POST" });
    console.log(`Rolled back prompt ${promptId} (reverted ${gitRes.revertedCommit?.slice(0, 7)})`);
  });

program
  .command("usage")
  .option("--task <id>", "Task ID")
  .action(async (opts: { task?: string }) => {
    const res = await apiRequest(opts.task ? `/v1/usage/tasks/${opts.task}` : "/v1/usage");
    console.log(JSON.stringify(res, null, 2));
  });

const modelCmd = program.command("model").description("Manage models");
modelCmd.command("list").action(async () => {
  const res = await apiRequest("/v1/models");
  const live = await discoverProviderModels();
  console.log(JSON.stringify({ registry: res, live }, null, 2));
});
modelCmd.command("use <modelId>").action(async (modelId: string) => {
  const cfg = await loadConfig();
  await saveConfig({ ...cfg, defaultModel: modelId });
  console.log(`Default model set to ${modelId}`);
});

program
  .command("connect [provider]")
  .description("Connect your own Antigravity, Claude, or Local LLM (or 'status')")
  .action(async (provider?: string) => {
    if (provider === "status") {
      await printProviderStatus();
      return;
    }
    await connectProviderInteractive(provider);
  });

const daemonCmd = program.command("daemon").description("Manage offline outbox & background sync");
daemonCmd
  .command("start")
  .description("Start background sync daemon (15s lease heartbeat & outbox replay)")
  .option("-f, --foreground", "Run daemon in the foreground")
  .action(async (opts: { foreground?: boolean }) => {
    const res = await startDaemon({ foreground: Boolean(opts.foreground) });
    if (res.alreadyRunning) {
      console.log(`InstantDev daemon already running (pid ${res.pid})`);
    } else {
      console.log(`InstantDev daemon started (pid ${res.pid}) — logs: ${res.logFile}`);
    }
  });

daemonCmd
  .command("stop")
  .description("Stop background sync daemon")
  .action(async () => {
    const res = await stopDaemon();
    if (res.stopped) {
      console.log(`InstantDev daemon stopped (pid ${res.pid})`);
    } else {
      console.log("InstantDev daemon is not running");
    }
  });

daemonCmd
  .command("run", { hidden: true })
  .action(async () => {
    await runDaemonLoop();
  });

daemonCmd.command("status").action(async () => {
  const status = await getDaemonStatus();
  console.log(`Daemon: ${status.running ? `running (pid ${status.pid})` : "stopped"}`);
  console.log(`Queued outbox events: ${status.outboxCount}`);
  console.log(`Log file: ${status.logFile}`);
});

daemonCmd
  .command("flush")
  .description("Replay queued outbox events in FIFO order (or --discard to clear)")
  .option("--discard", "Discard queued outbox events without replaying")
  .action(async (opts: { discard?: boolean }) => {
    if (opts.discard) {
      await clearOutbox();
      console.log("Discarded queued outbox events");
      return;
    }
    const res = await replayOutbox();
    console.log(
      `Outbox replay: ${res.replayed} replayed, ${res.dropped} dropped, ${res.remaining} remaining${res.offline ? " (still offline)" : ""}`
    );
  });

const cfgCmd = program.command("config").description("Get or set CLI config");
cfgCmd.command("get <key>").action(async (key: string) => {
  const cfg = await loadConfig();
  console.log((cfg as unknown as Record<string, unknown>)[key]);
});
cfgCmd.command("set <key> <value>").action(async (key: string, value: string) => {
  const cfg = await loadConfig();
  (cfg as unknown as Record<string, unknown>)[key] = value;
  await saveConfig(cfg);
  console.log(`Set ${key}=${value}`);
});

program
  .command("pr <taskId>")
  .description("Push task branch (approval-gated) and open a GitHub Pull Request with evidence")
  .option("--base <branch>", "Target base branch", "main")
  .option("--head <branch>", "Head branch (defaults to task branch)")
  .option("--repo <owner/repo>", "GitHub repository slug (owner/repo)")
  .option("--cwd <dir>", "Working directory", process.cwd())
  .action(
    async (
      taskId: string,
      opts: { base: string; head?: string; repo?: string; cwd: string }
    ) => {
      const taskInfo = await apiRequest<{ task: { branch?: string; title: string } }>(
        `/v1/tasks/${taskId}`
      );
      const head = opts.head ?? taskInfo.task.branch;
      if (!head) {
        throw new Error("Task has no git branch; pass --head <branch>");
      }

      let res = await apiRequest<{
        approvalRequired?: boolean;
        approvalId?: string;
        pullRequest?: { url: string; number?: number };
        preview?: { title: string; body: string; evidenceUrl: string };
      }>(`/v1/tasks/${taskId}/pr`, {
        method: "POST",
        body: { base: opts.base, head, ...(opts.repo ? { repo: opts.repo } : {}) },
      });

      if (res.approvalRequired && res.approvalId) {
        console.log(
          `Approval required for git_push (${res.approvalId}). Approve in the Web UI (Approvals queue) to continue…`
        );
        let status = "pending";
        const deadline = Date.now() + 10 * 60 * 1000;
        while (status === "pending" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2000));
          const list = await apiRequest<{ approvals: Array<{ id: string; status: string }> }>(
            "/v1/approvals"
          );
          const found = list.approvals.find((a) => a.id === res.approvalId);
          if (found) status = found.status;
        }
        if (status !== "approved") {
          console.error(`PR creation not approved (status: ${status}).`);
          process.exit(EXIT_GENERIC);
        }
        const pushed = await pushBranch(opts.cwd, head);
        if (!pushed.ok) {
          console.warn(`Warning: git push failed (${pushed.error}); attempting PR creation anyway…`);
        }
        res = await apiRequest(`/v1/tasks/${taskId}/pr`, {
          method: "POST",
          body: { base: opts.base, head, ...(opts.repo ? { repo: opts.repo } : {}) },
        });
      }

      if (res.pullRequest?.url) {
        console.log(`Opened Pull Request #${res.pullRequest.number ?? ""}: ${res.pullRequest.url}`);
      } else if (res.preview) {
        console.log(`PR Preview (${res.preview.title}):\n${res.preview.body}`);
      }
    }
  );

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(EXIT_GENERIC);
});
