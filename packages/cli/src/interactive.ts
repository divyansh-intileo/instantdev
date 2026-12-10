import fs from "node:fs";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { confirm, input as promptInput, password, select } from "@inquirer/prompts";
import { scanText } from "@aigov/governance";
import type { AigovRuntime } from "./runtime.js";

function listAllModelTargets(rt: AigovRuntime): Array<{
  target: string;
  label: string;
}> {
  return rt.store
    .listResources()
    .filter((r) => r.resource.kind !== "coding_agent")
    .flatMap((r) =>
      r.resource.models.map((m) => ({
        target: `${r.resource.provider}:${m.name}`,
        label: `${r.resource.provider}:${m.name}  [${r.resource.kind} · ${r.resource.alias} · ${r.resource.approval_state}]`,
      }))
    );
}

export async function promptAddResource(rt: AigovRuntime): Promise<string | null> {
  const kind = await select<"local" | "claude" | "antigravity" | "cursor" | "cancel">({
    message: "Which AI resource do you want to connect?",
    choices: [
      {
        name: "Local LLM (Ollama / vLLM / LM Studio)",
        value: "local",
      },
      {
        name: "Claude (Anthropic API key — stored in OS keychain)",
        value: "claude",
      },
      {
        name: "Antigravity (Coding Agent — Continuation Pack handoff)",
        value: "antigravity",
      },
      {
        name: "Cursor (Coding Agent — Continuation Pack handoff)",
        value: "cursor",
      },
      { name: "Back", value: "cancel" },
    ],
  });

  if (kind === "cancel") return null;

  if (kind === "antigravity" || kind === "cursor") {
    const alias = await promptInput({
      message: `Alias for ${kind}:`,
      default: kind,
    });
    const workspaceDir = await promptInput({
      message: "Workspace directory for Continuation Pack handoffs:",
      default: process.cwd(),
    });
    const rec = await rt.addAgentResource({
      tool: kind,
      alias,
      workspaceDir,
    });
    console.log(
      `\n✓ Connected ${kind} coding agent "${rec.alias}" (uses Continuation Pack handoffs; never reads tool session/auth files).\n`
    );
    return null;
  }

  if (kind === "local") {
    const provider = await promptInput({
      message: "Provider name:",
      default: "ollama",
    });
    const alias = await promptInput({
      message: "Alias for this connection:",
      default: provider,
    });
    const endpoint = await promptInput({
      message: "Endpoint URL:",
      default: "http://127.0.0.1:11434",
    });
    const model = await promptInput({
      message: "Model name:",
      default: "llama3.1:8b",
    });
    const rec = await rt.addLocalResource({ alias, provider, endpoint, model });
    console.log(`\n✓ Connected local resource "${rec.alias}" (${rec.provider}:${model}).\n`);
    return `${rec.provider}:${model}`;
  }

  const alias = await promptInput({
    message: "Alias for this Claude connection:",
    default: "anthropic",
  });
  const model = await promptInput({
    message: "Claude model:",
    default: "claude-3-7-sonnet",
  });
  const apiKey = await password({
    message: "Anthropic API key (stored in OS keychain only):",
    mask: "*",
    validate: (val) => (val.trim().length > 0 ? true : "API key cannot be empty"),
  });
  const rec = await rt.addClaudeResource({ alias, apiKey: apiKey.trim(), model });
  console.log(`\n✓ Connected Claude resource "${rec.alias}" (${rec.provider}:${model}).\n`);
  return `${rec.provider}:${model}`;
}

export async function pickModelTarget(rt: AigovRuntime): Promise<string | null> {
  let targets = listAllModelTargets(rt);
  while (targets.length === 0) {
    console.log(
      "\nNo chat model (Local LLM / Claude) is connected yet.\n" +
        "(Note: Antigravity and Cursor are coding agents that use Continuation Pack handoffs, not chat-completion APIs.)"
    );
    const addNow = await confirm({
      message: "Connect a Local LLM (Ollama) or Claude model now to start chatting?",
      default: true,
    });
    if (!addNow) return null;
    await promptAddResource(rt);
    targets = listAllModelTargets(rt);
  }

  return select<string>({
    message: "Select a chat model:",
    choices: targets.map((t) => ({ name: t.label, value: t.target })),
  });
}

export async function runInteractiveChat(
  rt: AigovRuntime,
  initialModel?: string,
  initialSessionId?: string
): Promise<void> {
  const target = initialModel ?? (await pickModelTarget(rt));
  if (!target) {
    console.log("No model selected.");
    return;
  }

  let currentTarget = target;
  const sessionId =
    initialSessionId ??
    rt.store.createTaskAndSession("Interactive chat", currentTarget).id;

  console.log(`\n┌─ AIGov Governed Chat ─────────────────────────────────────`);
  console.log(`│ Session : ${sessionId}`);
  console.log(`│ Model   : ${currentTarget}`);
  console.log(`│ Commands: /help  /model  /compact  /stats  /why  /audit  /exit`);
  console.log(`└───────────────────────────────────────────────────────────`);

  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const line = (await rl.question("\nyou> ")).trim();
      if (!line) continue;
      if (line === "/exit" || line === "/quit") break;

      if (line === "/help") {
        console.log(
          [
            "  /model [p:m]  Switch model (interactive picker if omitted)",
            "  /compact      Compact older turns into a rolling summary",
            "  /stats        Show token usage & context health",
            "  /why          Show recent governance & audit decisions",
            "  /audit        Verify hash-chained audit log integrity",
            "  /exit         Leave chat",
          ].join("\n")
        );
        continue;
      }

      if (line === "/model" || line.startsWith("/model ")) {
        const arg = line.slice(6).trim();
        let nextTarget: string | null = arg || null;
        if (!nextTarget) {
          rl.pause();
          nextTarget = await pickModelTarget(rt);
          rl.resume();
        }
        if (nextTarget) {
          try {
            const switched = rt.switchModel({ sessionId, toTarget: nextTarget });
            currentTarget = switched.to;
            console.log(`✓ Switched to ${currentTarget} (model.switch logged).`);
          } catch (err) {
            console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        continue;
      }

      if (line === "/compact") {
        const compacted = rt.compactSession(sessionId);
        console.log(
          `✓ Compacted ${compacted.compacted_message_ids.length} older messages.`
        );
        continue;
      }

      if (line === "/stats") {
        console.log(
          JSON.stringify(
            {
              contextHealth: rt.getContextHealth(sessionId),
              usageByModel: rt.store.summarizeUsageByModel(),
            },
            null,
            2
          )
        );
        continue;
      }

      if (line === "/why") {
        console.log(
          JSON.stringify(rt.audit.findByIdOrSession(sessionId).slice(-5), null, 2)
        );
        continue;
      }

      if (line === "/audit") {
        const check = rt.audit.verify();
        console.log(
          check.valid
            ? `✓ Audit chain intact (${check.count} events).`
            : `✗ Audit chain error: ${check.error}`
        );
        continue;
      }

      try {
        process.stdout.write("\nai> ");
        const res = await rt.executeAsk({
          prompt: line,
          target: currentTarget,
          sessionId,
          onToken: (t) => process.stdout.write(t),
        });
        process.stdout.write("\n");
        const findingsNote =
          res.findings.length > 0 ? ` | DLP: ${res.findings.join(", ")}` : "";
        console.log(
          `[tokens: ${res.input_tokens} in / ${res.output_tokens} out (${res.token_source})${findingsNote}]`
        );
      } catch (err) {
        console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    rl.close();
  }
}

export async function runInteractiveMenu(rt: AigovRuntime): Promise<void> {
  if (!fs.existsSync(rt.configPath)) {
    rt.initConfig();
  }

  console.log("\n╔══════════════════════════════════════════════════════════╗");
  console.log("║  AIGov CLI — Governed Multi-Model AI (Local Brain)       ║");
  console.log("╚══════════════════════════════════════════════════════════╝");

  while (true) {
    const action = await select<string>({
      message: "What would you like to do?",
      choices: [
        { name: "💬  Start or resume governed chat", value: "chat" },
        { name: "🔌  Connect an AI resource (Ollama / Claude / Antigravity / Cursor)", value: "add_resource" },
        { name: "🤝  Hand off session to Antigravity / Cursor", value: "handoff" },
        { name: "🛡️   Scan text for secrets & PII (DLP dry-run)", value: "scan" },
        { name: "📊  View usage summary & audit chain health", value: "status" },
        { name: "🩺  Run diagnostics (doctor)", value: "doctor" },
        { name: "🚪  Exit", value: "exit" },
      ],
    });

    if (action === "exit") {
      console.log("Goodbye.");
      return;
    }

    if (action === "add_resource") {
      await promptAddResource(rt);
      continue;
    }

    if (action === "handoff") {
      const sessions = rt.store.listSessions();
      if (sessions.length === 0) {
        console.log("\nNo sessions yet. Start a chat first before handing off.\n");
        continue;
      }
      const tool = await select<"antigravity" | "cursor">({
        message: "Which coding agent do you want to hand off to?",
        choices: [
          { name: "Antigravity", value: "antigravity" },
          { name: "Cursor", value: "cursor" },
        ],
      });
      const sessionId = await select<string>({
        message: "Select session to export as a Continuation Pack:",
        choices: sessions.slice(0, 10).map((s) => ({
          name: `${s.id} (${s.active_model ?? "unassigned"})`,
          value: s.id,
        })),
      });
      const res = await rt.exportAgentHandoff({ tool, sessionId });
      console.log(`\n✓ Exported DLP-checked Continuation Pack to:\n  ${res.handoff_file}\n`);
      continue;
    }

    if (action === "chat") {
      const sessions = rt.store.listSessions();
      let resumeId: string | undefined;
      if (sessions.length > 0) {
        const choice = await select<string>({
          message: "Start a new session or resume a recent one?",
          choices: [
            { name: "Start new chat session", value: "__new__" },
            ...sessions.slice(0, 5).map((s) => ({
              name: `Resume ${s.id} (${s.active_model ?? "unassigned"})`,
              value: s.id,
            })),
          ],
        });
        if (choice !== "__new__") {
          resumeId = choice;
        }
      }
      const existing = resumeId ? rt.store.getSession(resumeId) : null;
      await runInteractiveChat(
        rt,
        existing?.active_model ?? undefined,
        resumeId
      );
      continue;
    }

    if (action === "scan") {
      const text = await promptInput({ message: "Enter text to scan:" });
      const res = scanText(text);
      console.log(
        `\nAction: ${res.highest_action} | Data class: ${res.data_class} | Findings: ${res.findings.length}`
      );
      if (res.findings.length > 0) {
        console.log(`Redacted: ${res.redacted_text}`);
      }
      console.log("");
      continue;
    }

    if (action === "status") {
      const auditCheck = rt.audit.verify();
      console.log(
        JSON.stringify(
          {
            auditIntegrity: auditCheck,
            usageByModel: rt.store.summarizeUsageByModel(),
          },
          null,
          2
        )
      );
      continue;
    }

    if (action === "doctor") {
      const keychainOk = await rt.vault.isAvailable();
      const auditCheck = rt.audit.verify();
      console.log(
        JSON.stringify(
          {
            node: process.version,
            homeDir: rt.homeDir,
            keychainAvailable: keychainOk,
            auditIntegrity: auditCheck,
            registeredResources: rt.store.listResources().length,
          },
          null,
          2
        )
      );
    }
  }
}
