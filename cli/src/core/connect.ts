import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  loadConfig,
  loadProviderSecrets,
  saveConfig,
  saveProviderSecrets,
} from "./auth.js";
import { maskSecrets } from "./masking.js";
import { c, printWarningBox } from "./ui.js";

export async function confirmSecretHandling(
  promptText: string,
  externalRl?: readline.Interface
): Promise<"mask" | "remove" | "raw" | "cancel"> {
  const preview = maskSecrets(promptText);
  if (preview.count === 0) return "mask";
  if (!process.stdin.isTTY && !externalRl) return "mask";

  const rl = externalRl ?? readline.createInterface({ input, output, terminal: true });
  const ownRl = !externalRl;
  try {
    printWarningBox(
      `Detected ${preview.count} confidential item(s) in your prompt`,
      [
        `${c.cyan("[1]")} Mask confidential data («SECRET_N») and send ${c.green("(Recommended)")}`,
        `${c.cyan("[2]")} Remove confidential data from prompt and send`,
        `${c.cyan("[3]")} Continue anyway (send unmasked)`,
        `${c.cyan("[4]")} Cancel`,
      ]
    );
    const ans = (await rl.question(c.bold("Choose [1-4] (default 1): "))).trim();
    if (ans === "2") return "remove";
    if (ans === "3") return "raw";
    if (ans === "4") return "cancel";
    return "mask";
  } finally {
    if (ownRl) rl.close();
  }
}

export type ProviderName = "claude" | "antigravity" | "local";

export async function printProviderStatus(): Promise<void> {
  const secrets = await loadProviderSecrets();
  const cfg = await loadConfig();
  const claudeReady = Boolean(process.env.ANTHROPIC_API_KEY ?? secrets.anthropicApiKey);
  const agyReady = Boolean(
    process.env.ANTIGRAVITY_CMD ??
      secrets.antigravityCommand ??
      process.env.ANTIGRAVITY_API_KEY ??
      secrets.antigravityApiKey
  );
  const localUrl = process.env.LOCAL_LLM_URL ?? secrets.localLlmUrl ?? "http://127.0.0.1:11434/v1";

  console.log(`Default model: ${cfg.defaultModel}`);
  console.log(`  claude:      ${claudeReady ? "connected" : "not connected"}`);
  console.log(
    `  antigravity: ${agyReady ? `connected (${secrets.antigravityCommand ? "CLI" : "API"})` : "not connected"}`
  );
  console.log(`  local-llm:   ${localUrl}`);
}

export async function connectProviderInteractive(
  providerArg?: string,
  externalRl?: readline.Interface
): Promise<string | null> {
  const rl = externalRl ?? readline.createInterface({ input, output, terminal: true });
  const ownRl = !externalRl;

  try {
    let provider = providerArg?.toLowerCase();
    if (!provider) {
      const choice = await rl.question(
        "Which provider to connect? [1] claude  [2] antigravity  [3] local: "
      );
      const map: Record<string, string> = { "1": "claude", "2": "antigravity", "3": "local" };
      provider = map[choice.trim()] ?? choice.trim().toLowerCase();
    }

    const secrets = await loadProviderSecrets();
    const cfg = await loadConfig();

    if (provider === "claude") {
      const key = (await rl.question("Enter Anthropic API key (sk-ant-...): ")).trim();
      if (!key) {
        console.log("Cancelled (no key entered).");
        return null;
      }
      await saveProviderSecrets({ ...secrets, anthropicApiKey: key });
      const makeDefault = (await rl.question("Set claude-sonnet-4-20250514 as default model? (Y/n): ")).trim().toLowerCase();
      if (makeDefault !== "n") {
        await saveConfig({ ...cfg, defaultModel: "claude-sonnet-4-20250514" });
      }
      console.log("Connected Claude (encrypted locally in ~/.instantdev/providers.enc).");
      return "claude-sonnet-4-20250514";
    }

    if (provider === "antigravity" || provider === "agy") {
      const mode = (
        await rl.question("Connect Antigravity via [1] API key (Gemini/custom URL) or [2] local CLI command? (1/2): ")
      ).trim();

      if (mode === "2") {
        const cmd = (await rl.question("Enter local Antigravity command (e.g. agy run): ")).trim();
        if (!cmd) return null;
        const next = { ...secrets, antigravityCommand: cmd };
        delete next.antigravityApiKey;
        delete next.antigravityUrl;
        await saveProviderSecrets(next);
      } else {
        const key = (await rl.question("Enter Antigravity / Gemini API key: ")).trim();
        if (!key) return null;
        const url = (await rl.question("Custom OpenAI-compatible URL (leave blank for Gemini API): ")).trim();
        const next = {
          ...secrets,
          antigravityApiKey: key,
          ...(url ? { antigravityUrl: url } : {}),
        };
        delete next.antigravityCommand;
        if (!url) delete next.antigravityUrl;
        await saveProviderSecrets(next);
      }
      const makeDefault = (await rl.question("Set antigravity-coding-1 as default model? (Y/n): ")).trim().toLowerCase();
      if (makeDefault !== "n") {
        await saveConfig({ ...cfg, defaultModel: "antigravity-coding-1" });
      }
      console.log("Connected Antigravity (encrypted locally in ~/.instantdev/providers.enc).");
      return "antigravity-coding-1";
    }

    if (provider === "local" || provider === "local-llm" || provider === "ollama") {
      const url = (
        await rl.question("Local LLM OpenAI-compatible URL [http://127.0.0.1:11434/v1]: ")
      ).trim() || "http://127.0.0.1:11434/v1";
      const key = (await rl.question("Optional API key (leave blank for Ollama/LM Studio): ")).trim();
      const modelId = (await rl.question("Model name [local-llama3]: ")).trim() || "local-llama3";
      const normalizedModel = modelId.startsWith("local-") ? modelId : `local-${modelId}`;

      await saveProviderSecrets({
        ...secrets,
        localLlmUrl: url,
        ...(key ? { localLlmApiKey: key } : {}),
      });
      await saveConfig({ ...cfg, defaultModel: normalizedModel });
      console.log(`Connected Local LLM at ${url} (default model: ${normalizedModel}).`);
      return normalizedModel;
    }

    console.log(`Unknown provider '${provider}'. Choose: claude, antigravity, or local.`);
    return null;
  } finally {
    if (ownRl) rl.close();
  }
}
