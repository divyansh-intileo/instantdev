#!/usr/bin/env node
import fs from "node:fs";
import { Command } from "commander";
import { CentralClient } from "@aigov/central-sync";
import { fileArtefactCheck, runIndependentVerification } from "@aigov/core";
import { mergePolicies, scanText } from "@aigov/governance";
import { routeRequest } from "@aigov/router";
import { parseModelTarget, PolicyRulesSchema } from "@aigov/schemas";
import {
  promptAddResource,
  runInteractiveChat,
  runInteractiveMenu,
} from "./interactive.js";
import { AigovRuntime } from "./runtime.js";

const program = new Command();

program
  .name("aigov")
  .description("Governed multi-model AI CLI (Local Brain)")
  .version("0.1.0")
  .action(async () => {
    const rt = new AigovRuntime();
    try {
      await runInteractiveMenu(rt);
    } finally {
      rt.close();
    }
  });

program
  .command("init")
  .description("Initialize local config, SQLite store, and audit log")
  .option("--central-url <url>", "InstantDev Central Brain URL")
  .action((opts: { centralUrl?: string }) => {
    const rt = new AigovRuntime();
    try {
      const cfg = rt.initConfig(opts.centralUrl);
      console.log(`Initialized AIGov workspace at ${cfg.homeDir}`);
    } finally {
      rt.close();
    }
  });

program
  .command("login")
  .description("Sign in to InstantDev via OAuth 2.0 device flow")
  .action(async () => {
    const rt = new AigovRuntime();
    try {
      const cfg = rt.getConfig();
      const client = new CentralClient(cfg.centralUrl);
      const flow = await client.initiateDeviceFlow();
      console.log(`Open: ${flow.verification_uri_complete ?? flow.verification_uri}`);
      console.log(`User code: ${flow.user_code}`);
      console.log("Waiting for authorization...");
      const deadline = Date.now() + flow.expires_in * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, flow.interval * 1000));
        try {
          const tokens = await client.pollDeviceToken(flow.device_code);
          await rt.vault.setSecret("instantdev:access_token", tokens.access_token);
          await rt.vault.setSecret("instantdev:refresh_token", tokens.refresh_token);
          const bundle = await client.fetchSignedPolicyBundle(tokens.access_token);
          rt.store.cachePolicyBundle(bundle);
          console.log(`Logged in. Cached policy bundle ${bundle.policy_version}.`);
          return;
        } catch {
          // Continue polling until authorized or expired
        }
      }
      throw new Error("Device login timed out.");
    } finally {
      rt.close();
    }
  });

program
  .command("logout")
  .description("Revoke and wipe InstantDev tokens from OS keychain")
  .action(async () => {
    const rt = new AigovRuntime();
    try {
      const refresh = await rt.vault.getSecret("instantdev:refresh_token");
      if (refresh) {
        const client = new CentralClient(rt.getConfig().centralUrl);
        await client.revokeToken(refresh).catch(() => undefined);
      }
      await rt.vault.deleteSecret("instantdev:access_token");
      await rt.vault.deleteSecret("instantdev:refresh_token");
      console.log("Logged out and wiped local tokens.");
    } finally {
      rt.close();
    }
  });

program
  .command("whoami")
  .description("Show current InstantDev user, org, role, and policy version")
  .action(async () => {
    const rt = new AigovRuntime();
    try {
      const token = await rt.vault.getSecret("instantdev:access_token");
      if (!token) {
        console.log("Not logged in. Run `aigov login`.");
        return;
      }
      const client = new CentralClient(rt.getConfig().centralUrl);
      const me = await client.fetchMe(token);
      console.log(JSON.stringify(me, null, 2));
    } finally {
      rt.close();
    }
  });

const resourceCmd = program.command("resource").description("Manage user-owned AI resources");

resourceCmd
  .command("add")
  .description("Connect a local LLM, Claude, Antigravity, or Cursor (interactive if no args)")
  .argument("[kind]", "local | claude | antigravity | cursor")
  .option("--alias <alias>", "Resource alias")
  .option("--endpoint <url>", "Local LLM endpoint URL", "http://127.0.0.1:11434")
  .option("--model <name>", "Model name")
  .option("--api-key <key>", "API key (stored in OS keychain only)")
  .option("--workspace <dir>", "Workspace directory (for antigravity/cursor)")
  .action(
    async (
      kind: string | undefined,
      opts: {
        alias?: string;
        endpoint: string;
        model?: string;
        apiKey?: string;
        workspace?: string;
      }
    ) => {
      const rt = new AigovRuntime();
      try {
        if (!kind) {
          await promptAddResource(rt);
          return;
        }
        const alias = opts.alias ?? kind;
        if (kind === "local") {
          const rec = await rt.addLocalResource({
            alias,
            endpoint: opts.endpoint,
            model: opts.model ?? "llama3.1:8b",
            ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
          });
          console.log(`Registered local resource "${rec.alias}".`);
        } else if (kind === "claude") {
          if (!opts.apiKey) {
            throw new Error("--api-key is required for claude resources.");
          }
          const rec = await rt.addClaudeResource({
            alias,
            apiKey: opts.apiKey,
            ...(opts.model ? { model: opts.model } : {}),
          });
          console.log(`Registered Claude resource "${rec.alias}" (key stored in vault).`);
        } else if (kind === "antigravity" || kind === "cursor") {
          const rec = await rt.addAgentResource({
            tool: kind,
            alias,
            ...(opts.workspace ? { workspaceDir: opts.workspace } : {}),
          });
          console.log(`Registered coding agent "${rec.alias}" (${kind}).`);
        } else {
          throw new Error(
            `Unsupported resource kind "${kind}". Use "local", "claude", "antigravity", or "cursor".`
          );
        }
      } finally {
        rt.close();
      }
    }
  );

resourceCmd
  .command("list")
  .description("List registered local and cloud resources")
  .action(() => {
    const rt = new AigovRuntime();
    try {
      const items = rt.store.listResources().map((r) => ({
        alias: r.resource.alias,
        kind: r.resource.kind,
        provider: r.resource.provider,
        approval_state: r.resource.approval_state,
        models: r.resource.models.map((m) => m.name),
      }));
      console.log(JSON.stringify(items, null, 2));
    } finally {
      rt.close();
    }
  });

resourceCmd
  .command("remove")
  .argument("<alias>")
  .action(async (alias: string) => {
    const rt = new AigovRuntime();
    try {
      const removed = await rt.removeResource(alias);
      console.log(removed ? `Removed "${alias}".` : `Resource "${alias}" not found.`);
    } finally {
      rt.close();
    }
  });

program
  .command("ask")
  .description("One-shot governed prompt")
  .argument("<prompt>", "Prompt text")
  .requiredOption("-m, --model <provider:model>", "Target <provider>:<model>")
  .option("-s, --session <id>", "Existing session ID")
  .option("--json", "Emit JSON output")
  .action(
    async (
      prompt: string,
      opts: { model: string; session?: string; json?: boolean }
    ) => {
      const rt = new AigovRuntime();
      try {
        const res = await rt.executeAsk({
          prompt,
          target: opts.model,
          ...(opts.session ? { sessionId: opts.session } : {}),
          ...(!opts.json ? { onToken: (t: string) => process.stdout.write(t) } : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          process.stdout.write("\n");
        }
      } finally {
        rt.close();
      }
    }
  );

program
  .command("chat")
  .description("Interactive governed chat REPL (prompts for model if omitted)")
  .option("-m, --model <provider:model>", "Initial <provider>:<model>")
  .option("-s, --session <id>", "Resume session ID")
  .action(async (opts: { model?: string; session?: string }) => {
    const rt = new AigovRuntime();
    try {
      await runInteractiveChat(rt, opts.model, opts.session);
    } finally {
      rt.close();
    }
  });

const contextCmd = program
  .command("context")
  .description("Inspect budget, compact history, or emit Continuation Pack");

contextCmd
  .command("show")
  .requiredOption("-s, --session <id>", "Session ID")
  .action((opts: { session: string }) => {
    const rt = new AigovRuntime();
    try {
      console.log(JSON.stringify(rt.getContextHealth(opts.session), null, 2));
    } finally {
      rt.close();
    }
  });

contextCmd
  .command("compact")
  .requiredOption("-s, --session <id>", "Session ID")
  .option("--keep <n>", "Recent messages to keep uncompacted", "2")
  .action((opts: { session: string; keep: string }) => {
    const rt = new AigovRuntime();
    try {
      const res = rt.compactSession(opts.session, Number(opts.keep));
      console.log(JSON.stringify(res, null, 2));
    } finally {
      rt.close();
    }
  });

contextCmd
  .command("pack")
  .requiredOption("-s, --session <id>", "Session ID")
  .option("--goal <text>", "Explicit goal override")
  .action((opts: { session: string; goal?: string }) => {
    const rt = new AigovRuntime();
    try {
      const pack = rt.buildSessionContinuationPack(opts.session, opts.goal);
      console.log(JSON.stringify(pack, null, 2));
    } finally {
      rt.close();
    }
  });

const sessionCmd = program.command("session").description("Manage sessions");

sessionCmd.command("list").action(() => {
  const rt = new AigovRuntime();
  try {
    console.log(JSON.stringify(rt.store.listSessions(), null, 2));
  } finally {
    rt.close();
  }
});

sessionCmd
  .command("show")
  .argument("<id>")
  .action((id: string) => {
    const rt = new AigovRuntime();
    try {
      const session = rt.store.getSession(id);
      if (!session) throw new Error(`Session "${id}" not found.`);
      console.log(
        JSON.stringify(
          {
            session,
            messages: rt.store.assembleMessagesForTarget(id, "cloud_model"),
          },
          null,
          2
        )
      );
    } finally {
      rt.close();
    }
  });

sessionCmd
  .command("export")
  .argument("<id>")
  .action((id: string) => {
    const rt = new AigovRuntime();
    try {
      const session = rt.store.getSession(id);
      if (!session) throw new Error(`Session "${id}" not found.`);
      // Export always uses cloud_model (redacted content_safe) and never credentials
      console.log(
        JSON.stringify(
          {
            session_id: session.id,
            task_id: session.task_id,
            active_model: session.active_model,
            messages: rt.store.assembleMessagesForTarget(id, "cloud_model"),
            continuation_pack: rt.buildSessionContinuationPack(id),
          },
          null,
          2
        )
      );
    } finally {
      rt.close();
    }
  });

const policyCmd = program
  .command("policy")
  .description("Inspect, test, and lint layered policies");

policyCmd.command("show").action(() => {
  const rt = new AigovRuntime();
  try {
    const effective = rt.getEffectivePolicy();
    const { trace } = mergePolicies([{ layer: "org", rules: effective }]);
    console.log(JSON.stringify({ effective, trace }, null, 2));
  } finally {
    rt.close();
  }
});

policyCmd
  .command("test")
  .argument("<prompt>", "Prompt text to dry-run against DLP and router")
  .action((prompt: string) => {
    const rt = new AigovRuntime();
    try {
      const dlp = scanText(prompt);
      const entries = rt.store.listResources().map((r) => ({
        resource: r.resource,
        health_status: "healthy" as const,
        last_checked_at: null,
      }));
      const routing = routeRequest({
        entries,
        dataClass: dlp.data_class,
        policy: rt.getEffectivePolicy(),
        bundle: rt.store.getCachedPolicyBundle(),
      });
      console.log(JSON.stringify({ dlp, routing }, null, 2));
    } finally {
      rt.close();
    }
  });

policyCmd
  .command("lint")
  .argument("<file>", "JSON policy file to validate")
  .action((file: string) => {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const parsed = PolicyRulesSchema.parse(raw);
    console.log(JSON.stringify({ valid: true, rules: parsed }, null, 2));
  });

const modelCmd = program
  .command("model")
  .description("Model registry, explicit selection, and health");

modelCmd.command("list").action(() => {
  const rt = new AigovRuntime();
  try {
    const models = rt.store.listResources().flatMap((r) =>
      r.resource.models.map((m) => ({
        target: `${r.resource.provider}:${m.name}`,
        alias: r.resource.alias,
        kind: r.resource.kind,
        approval_state: r.resource.approval_state,
      }))
    );
    console.log(JSON.stringify(models, null, 2));
  } finally {
    rt.close();
  }
});

modelCmd
  .command("use")
  .argument("<provider:model>")
  .requiredOption("-s, --session <id>", "Session ID")
  .action((target: string, opts: { session: string }) => {
    const rt = new AigovRuntime();
    try {
      parseModelTarget(target);
      const res = rt.switchModel({ sessionId: opts.session, toTarget: target });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      rt.close();
    }
  });

modelCmd.command("health").action(() => {
  const rt = new AigovRuntime();
  try {
    const items = rt.store.listResources().map((r) => ({
      alias: r.resource.alias,
      provider: r.resource.provider,
      approval_state: r.resource.approval_state,
      endpoint_configured: Boolean(r.endpointLocal),
    }));
    console.log(JSON.stringify(items, null, 2));
  } finally {
    rt.close();
  }
});

program
  .command("approve")
  .description("Approve a pending governance request")
  .argument("<id>")
  .option("--note <text>", "Optional resolution note")
  .action((id: string, opts: { note?: string }) => {
    const rt = new AigovRuntime();
    try {
      const ok = rt.store.resolveApproval(id, "approved", opts.note);
      if (!ok) throw new Error(`Pending approval "${id}" not found.`);
      rt.audit.append({
        event_type: "approval.resolved",
        actor: "local-user",
        source: "aigov approve",
        payload: { approval_id: id, decision: "approved", note: opts.note ?? null },
      });
      console.log(`Approved ${id}.`);
    } finally {
      rt.close();
    }
  });

program
  .command("deny")
  .description("Deny a pending governance request")
  .argument("<id>")
  .option("--note <text>", "Optional resolution note")
  .action((id: string, opts: { note?: string }) => {
    const rt = new AigovRuntime();
    try {
      const ok = rt.store.resolveApproval(id, "denied", opts.note);
      if (!ok) throw new Error(`Pending approval "${id}" not found.`);
      rt.audit.append({
        event_type: "approval.resolved",
        actor: "local-user",
        source: "aigov deny",
        payload: { approval_id: id, decision: "denied", note: opts.note ?? null },
      });
      console.log(`Denied ${id}.`);
    } finally {
      rt.close();
    }
  });

program
  .command("explain")
  .description("Explain governance/routing decisions for an event or session ID")
  .argument("<id>")
  .action((id: string) => {
    const rt = new AigovRuntime();
    try {
      const events = rt.audit.findByIdOrSession(id);
      console.log(JSON.stringify(events, null, 2));
    } finally {
      rt.close();
    }
  });

const agentCmd = program
  .command("agent")
  .description("Continuation Pack handoff with coding agents (Antigravity / Cursor)");

agentCmd
  .command("handoff")
  .argument("<tool>", "antigravity | cursor")
  .requiredOption("-s, --session <id>", "Session ID")
  .option("--workspace <dir>", "Workspace directory", process.cwd())
  .action(async (tool: string, opts: { session: string; workspace: string }) => {
    if (tool !== "antigravity" && tool !== "cursor") {
      throw new Error(`Unsupported agent "${tool}". Use "antigravity" or "cursor".`);
    }
    const rt = new AigovRuntime();
    try {
      const res = await rt.exportAgentHandoff({
        tool,
        sessionId: opts.session,
        workspaceDir: opts.workspace,
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      rt.close();
    }
  });

agentCmd
  .command("import")
  .argument("<tool>", "antigravity | cursor")
  .argument("<file>", "Path to .pack.json handoff file")
  .action(async (tool: string, file: string) => {
    if (tool !== "antigravity" && tool !== "cursor") {
      throw new Error(`Unsupported agent "${tool}". Use "antigravity" or "cursor".`);
    }
    const rt = new AigovRuntime();
    try {
      const pack = await rt.importAgentHandoff(tool, file);
      console.log(JSON.stringify(pack, null, 2));
    } finally {
      rt.close();
    }
  });

program
  .command("scan")
  .description("Dry-run DLP detection on text")
  .argument("<text>")
  .action((text: string) => {
    console.log(JSON.stringify(scanText(text), null, 2));
  });

const auditCmd = program.command("audit").description("Inspect and verify audit log");

auditCmd
  .command("tail")
  .option("-n, --lines <count>", "Number of events", "20")
  .action((opts: { lines: string }) => {
    const rt = new AigovRuntime();
    try {
      console.log(JSON.stringify(rt.audit.tail(Number(opts.lines)), null, 2));
    } finally {
      rt.close();
    }
  });

auditCmd.command("verify").action(() => {
  const rt = new AigovRuntime();
  try {
    const result = rt.audit.verify();
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exitCode = 1;
  } finally {
    rt.close();
  }
});

auditCmd.command("export").action(() => {
  const rt = new AigovRuntime();
  try {
    console.log(JSON.stringify(rt.audit.readAll(), null, 2));
  } finally {
    rt.close();
  }
});

const taskCmd = program
  .command("task")
  .description("Governed task mode and independent verification");

taskCmd
  .command("create")
  .requiredOption("--title <title>", "Task title")
  .option("--model <provider:model>", "Initial model target")
  .option("--criteria <items...>", "Acceptance criteria")
  .action((opts: { title: string; model?: string; criteria?: string[] }) => {
    const rt = new AigovRuntime();
    try {
      const session = rt.store.createTaskAndSession(
        opts.title,
        opts.model,
        opts.criteria ?? []
      );
      console.log(JSON.stringify(session, null, 2));
    } finally {
      rt.close();
    }
  });

taskCmd.command("list").action(() => {
  const rt = new AigovRuntime();
  try {
    console.log(JSON.stringify(rt.store.listTasks(), null, 2));
  } finally {
    rt.close();
  }
});

taskCmd
  .command("verify")
  .argument("<task_id>")
  .option("--file <path...>", "Artefact file paths to verify independently")
  .action(async (taskId: string, opts: { file?: string[] }) => {
    const rt = new AigovRuntime();
    try {
      const checks = (opts.file ?? []).map((f) => fileArtefactCheck(f));
      const report = await runIndependentVerification({
        store: rt.store,
        audit: rt.audit,
        taskId,
        actor: "local-user",
        checks,
      });
      console.log(JSON.stringify(report, null, 2));
      if (!report.verified) process.exitCode = 1;
    } finally {
      rt.close();
    }
  });

program
  .command("usage")
  .description("Token and cost attribution summary")
  .option("--by <dimension>", "model | task | day", "model")
  .action((opts: { by: string }) => {
    const rt = new AigovRuntime();
    try {
      if (opts.by === "task") {
        console.log(JSON.stringify(rt.store.summarizeUsageByTask(), null, 2));
      } else if (opts.by === "day") {
        console.log(JSON.stringify(rt.store.summarizeUsageByDay(), null, 2));
      } else {
        console.log(JSON.stringify(rt.store.summarizeUsageByModel(), null, 2));
      }
    } finally {
      rt.close();
    }
  });

program
  .command("doctor")
  .description("Diagnostics: versions, keychain, policy, store integrity")
  .action(async () => {
    const rt = new AigovRuntime();
    try {
      const keychainOk = await rt.vault.isAvailable();
      const auditCheck = rt.audit.verify();
      const policy = rt.getEffectivePolicy();
      console.log(
        JSON.stringify(
          {
            node: process.version,
            homeDir: rt.homeDir,
            keychainAvailable: keychainOk,
            auditIntegrity: auditCheck,
            registeredResources: rt.store.listResources().length,
            effectivePolicy: policy,
          },
          null,
          2
        )
      );
    } finally {
      rt.close();
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
