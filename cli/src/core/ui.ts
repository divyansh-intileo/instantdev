const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const code = (n: string) => (useColor ? `\x1b[${n}m` : "");
const reset = code("0");

export const c = {
  bold: (s: string) => `${code("1")}${s}${reset}`,
  dim: (s: string) => `${code("2")}${s}${reset}`,
  cyan: (s: string) => `${code("36")}${s}${reset}`,
  indigo: (s: string) => `${code("94")}${s}${reset}`,
  green: (s: string) => `${code("32")}${s}${reset}`,
  yellow: (s: string) => `${code("33")}${s}${reset}`,
  red: (s: string) => `${code("31")}${s}${reset}`,
  magenta: (s: string) => `${code("35")}${s}${reset}`,
};

export function printBanner(info: {
  userLabel: string;
  model: string;
  projectLabel: string;
}): void {
  const w = 64;
  const line = "─".repeat(w);
  console.log("");
  console.log(c.indigo(`╭${line}╮`));
  console.log(
    `${c.indigo("│")} ${c.bold("◆ InstantDev CLI")} ${c.dim("v0.1.0 · Governed Local AI Runner")}`
  );
  console.log(
    `${c.indigo("│")} ${c.dim("User:")} ${info.userLabel}   ${c.dim("Model:")} ${c.cyan(info.model)}`
  );
  console.log(`${c.indigo("│")} ${c.dim("Repo:")} ${info.projectLabel}`);
  console.log(c.indigo(`╰${line}╯`));
  console.log(c.dim("  Type any prompt directly, press Tab for /commands, or /help\n"));
}

export function startSpinner(label: string): { stop: (clear?: boolean) => void } {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  const started = Date.now();
  let i = 0;

  if (!process.stdout.isTTY) {
    process.stdout.write(`${label}...\n`);
    return { stop: () => {} };
  }

  const timer = setInterval(() => {
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const frame = c.indigo(frames[i % frames.length]!);
    process.stdout.write(`\r\x1b[K${frame} ${label} ${c.dim(`(${secs}s)`)}`);
    i++;
  }, 80);

  return {
    stop: (clear = true) => {
      clearInterval(timer);
      if (clear) process.stdout.write("\r\x1b[K");
    },
  };
}

export function printResponseCard(opts: {
  model: string;
  text: string;
  taskId?: string;
  exitCode: number;
  durationMs: number;
  fromCache?: boolean;
  tokensUsed?: number;
  tokensSaved?: number;
}): void {
  const headerTag = opts.fromCache
    ? c.green("⚡ CACHE HIT")
    : c.indigo(`◆ ${opts.model}`);
  console.log(`\n${headerTag}`);
  console.log(c.dim("─".repeat(56)));
  console.log(opts.text.trim());
  console.log(c.dim("─".repeat(56)));

  const status =
    opts.exitCode === 0 ? c.green(`✓ exit ${opts.exitCode}`) : c.red(`✗ exit ${opts.exitCode}`);
  const parts = [status, `${(opts.durationMs / 1000).toFixed(2)}s`];
  if (opts.taskId) parts.push(`task ${opts.taskId.slice(-8)}`);
  if (opts.tokensUsed !== undefined) parts.push(`${opts.tokensUsed} tok`);
  if (opts.tokensSaved && opts.tokensSaved > 0) {
    parts.push(c.green(`saved ~${opts.tokensSaved} tok`));
  }
  console.log(c.dim(parts.join(" · ")));
}

export function printStep(
  kind: "info" | "read" | "edit" | "cmd" | "cache" | "verify" | "warn",
  message: string,
  detail?: string
): void {
  const icon =
    kind === "read"
      ? c.cyan("●")
      : kind === "edit"
        ? c.magenta("✎")
        : kind === "cmd"
          ? c.yellow("$")
          : kind === "cache"
            ? c.green("⚡")
            : kind === "verify"
              ? c.green("✓")
              : kind === "warn"
                ? c.yellow("⚠")
                : c.indigo("●");
  const suffix = detail ? ` ${c.dim(detail)}` : "";
  console.log(`  ${icon} ${message}${suffix}`);
}

export function printWarningBox(title: string, lines: string[]): void {
  console.log("");
  console.log(c.yellow(`╭─ ⚠ ${title} ${"─".repeat(Math.max(4, 50 - title.length))}╮`));
  for (const l of lines) {
    console.log(`${c.yellow("│")} ${l}`);
  }
  console.log(c.yellow(`╰${"─".repeat(56)}╯`));
}
