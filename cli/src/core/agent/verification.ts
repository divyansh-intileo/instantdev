import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { maskSecrets } from "../masking.js";

const exec = promisify(execFile);
export type VerificationCheck = "test" | "typecheck";
const commands = { test: ["npm", "test"], typecheck: ["npm", "run", "typecheck"] };

export async function verifyInContainer(
  workspace: string,
  image: string,
  check: VerificationCheck,
  signal: AbortSignal,
  run = exec,
) {
  if (!/^[a-z0-9][a-z0-9./:_@-]{0,254}$/i.test(image) || /[,"\n\r]/.test(workspace)) {
    return { error: "Invalid verification image or workspace path." };
  }
  const name = `instantdev-verify-${randomUUID()}`;
  const command = commands[check]!;
  const start = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    maxBuffer: 256 * 1024,
  };
  try {
    signal.throwIfAborted();
    await run("docker", [
      "create", "--name", name, "--pull=never", "--network=none", "--read-only",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=1000:1000",
      "--pids-limit=128", "--memory=2g", "--cpus=2",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m,mode=1777",
      "--env", "HOME=/tmp", "--mount", `type=bind,source=${workspace},target=/workspace,readonly`,
      "--workdir", "/workspace", image, ...command,
    ], { timeout: 10_000 });
    signal.throwIfAborted();
    try {
      const { stdout, stderr } = await run("docker", ["start", "--attach", name], start);
      return { passed: true, exitCode: 0, output: maskSecrets(stdout + "\n" + stderr).masked.slice(-4000) };
    } catch (err) {
      signal.throwIfAborted();
      const failure = err as { code?: number; stdout?: string; stderr?: string };
      return {
        passed: false,
        exitCode: typeof failure.code === "number" ? failure.code : null,
        output: maskSecrets([failure.stdout, failure.stderr].filter(Boolean).join("\n")).masked.slice(-4000),
      };
    }
  } catch (err) {
    signal.throwIfAborted();
    const code = (err as { code?: string }).code;
    return { error: code === "ENOENT" ? "Docker is unavailable." : "Could not create verification container." };
  } finally {
    await run("docker", ["rm", "--force", name], { timeout: 5_000 }).catch(() => {});
  }
}
