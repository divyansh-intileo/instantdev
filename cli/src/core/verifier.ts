import { exec } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { maskSecrets } from "./masking.js";

const execAsync = promisify(exec);

export interface VerificationResult {
  command: string;
  passed: boolean;
  exitCode: number;
  outputMasked: string;
  durationMs: number;
}

const SAFE_TEST_CMD_RE = /^(pnpm|npm|yarn|bun|npx|vitest|jest|pytest|go\s+test|cargo\s+test)\b/;

export async function detectVerificationCommand(
  workDir: string,
  proposedCommands: string[] = []
): Promise<string | null> {
  for (const cmd of proposedCommands) {
    const trimmed = cmd.trim();
    if (SAFE_TEST_CMD_RE.test(trimmed)) {
      return trimmed;
    }
  }

  try {
    const raw = await fs.readFile(path.join(workDir, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    const testScript = pkg.scripts?.test;
    if (testScript && !testScript.includes("no test specified")) {
      return "npm test";
    }
    if (pkg.scripts?.typecheck) {
      return "npm run typecheck";
    }
  } catch {
    // no package.json
  }

  return null;
}

export async function runVerification(
  workDir: string,
  command: string,
  timeoutMs = 60_000
): Promise<VerificationResult> {
  const started = Date.now();
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd: workDir,
      timeout: timeoutMs,
      maxBuffer: 5 * 1024 * 1024,
    });
    const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
    const { masked } = maskSecrets(combined.slice(-4000));
    return {
      command,
      passed: true,
      exitCode: 0,
      outputMasked: masked,
      durationMs: Date.now() - started,
    };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
    const { masked } = maskSecrets(combined.slice(-4000));
    return {
      command,
      passed: false,
      exitCode: typeof e.code === "number" ? e.code : 1,
      outputMasked: masked,
      durationMs: Date.now() - started,
    };
  }
}
