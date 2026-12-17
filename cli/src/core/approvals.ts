import type { ExecutionContract } from "@instantdev/shared";
import { apiRequest } from "./api.js";
import type { ProposedEdit } from "./guardrails.js";
import { subscribeChannel } from "./ws.js";

export type ApprovalRisk =
  | "migration"
  | "dependency_add"
  | "git_push"
  | "deploy"
  | "policy_change"
  | "destructive_cmd";

export interface RiskFinding {
  risk: ApprovalRisk;
  action: string;
  scope: string;
}

export function classifyRisk(
  edits: ProposedEdit[],
  commands: string[],
  requireApprovalFor: ExecutionContract["requireApprovalFor"]
): RiskFinding[] {
  const findings: RiskFinding[] = [];
  const required = new Set<string>(requireApprovalFor);

  for (const edit of edits) {
    const p = edit.path.toLowerCase();
    if (required.has("migration") && (p.includes("migration") || p.includes("migrate"))) {
      findings.push({ risk: "migration", action: `Modify migration file ${edit.path}`, scope: edit.path });
    } else if (
      required.has("dependency_add") &&
      (p.endsWith("package.json") ||
        p.endsWith("pnpm-lock.yaml") ||
        p.endsWith("requirements.txt") ||
        p.endsWith("go.mod") ||
        p.endsWith("cargo.toml"))
    ) {
      findings.push({ risk: "dependency_add", action: `Modify dependency manifest ${edit.path}`, scope: edit.path });
    } else if (required.has("policy_change") && (p.includes("policy") || p.startsWith(".instantdev/"))) {
      findings.push({ risk: "policy_change", action: `Modify policy file ${edit.path}`, scope: edit.path });
    }
  }

  for (const cmd of commands) {
    const low = cmd.toLowerCase();
    if (
      required.has("destructive_cmd") &&
      (/\brm\s+-rf\b/.test(low) ||
        low.includes("git reset --hard") ||
        low.includes("git push --force") ||
        low.includes("drop table"))
    ) {
      findings.push({ risk: "destructive_cmd", action: `Run destructive command: ${cmd}`, scope: cmd });
    } else if (required.has("git_push") && /\bgit\s+push\b/.test(low)) {
      findings.push({ risk: "git_push", action: `Push to git remote: ${cmd}`, scope: cmd });
    } else if (
      required.has("deploy") &&
      (/\b(deploy|terraform\s+apply|kubectl\s+apply|helm\s+upgrade|docker\s+push)\b/.test(low))
    ) {
      findings.push({ risk: "deploy", action: `Run deployment command: ${cmd}`, scope: cmd });
    } else if (
      required.has("dependency_add") &&
      /\b(npm\s+(i|install)|pnpm\s+(add|i|install)|yarn\s+add|pip\s+install)\b/.test(low)
    ) {
      findings.push({ risk: "dependency_add", action: `Install dependencies: ${cmd}`, scope: cmd });
    } else if (
      required.has("migration") &&
      /\b(migrate|prisma\s+migrate|drizzle-kit)\b/.test(low)
    ) {
      findings.push({ risk: "migration", action: `Run database migration: ${cmd}`, scope: cmd });
    }
  }

  return findings;
}

export async function waitForApprovalDecision(params: {
  taskId: string;
  promptId: string;
  finding: RiskFinding;
  signal?: AbortSignal;
  promptTerminal?: (question: string, signal: AbortSignal) => Promise<boolean>;
}): Promise<{ approved: boolean; decidedVia: "cli" | "web" | "expired" }> {
  const created = await apiRequest<{ id: string; expiresAt: string }>("/v1/approvals", {
    method: "POST",
    ...(params.signal ? { signal: params.signal } : {}),
    body: {
      taskId: params.taskId,
      promptId: params.promptId,
      action: params.finding.action,
      risk: params.finding.risk,
      scope: params.finding.scope,
      expiresInSeconds: 300,
    },
  });

  const approvalId = created.id;
  const ac = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, ac.signal]) : ac.signal;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let wsHandle: { close: () => void } | null = null;

  try {
    const racePromises: Array<Promise<{ approved: boolean; decidedVia: "cli" | "web" | "expired" }>> = [];

    if (params.signal) {
      signal.throwIfAborted();
      racePromises.push(new Promise((resolve) => {
        expiry = setTimeout(
          () => resolve({ approved: false, decidedVia: "expired" }),
          Math.max(0, Date.parse(created.expiresAt) - Date.now())
        );
      }));
      racePromises.push(new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    }

    // 1. WebSocket listener for Web UI decisions
    racePromises.push(
      new Promise((resolve) => {
        subscribeChannel(`task:${params.taskId}`, 0, (msg) => {
          if (
            msg.op === "event" &&
            msg.event?.type === "approval.decided" &&
            msg.event?.approvalId === approvalId
          ) {
            resolve({
              approved: msg.event.decision === "approved",
              decidedVia: (msg.event.decidedVia as "cli" | "web") ?? "web",
            });
          }
        })
          .then((h) => {
            if (signal.aborted) h.close();
            else wsHandle = h;
          })
          .catch(() => {});
      })
    );

    // 2. Fallback polling in case WS misses or is unavailable
    racePromises.push(
      new Promise((resolve) => {
        const timer = setInterval(async () => {
          if (signal.aborted) {
            clearInterval(timer);
            return;
          }
          try {
            const res = await apiRequest<{
              approvals: Array<{ id: string; status: string; decidedVia?: "cli" | "web" }>;
            }>("/v1/approvals", { signal });
            const found = res.approvals.find((a) => a.id === approvalId);
            if (found && found.status !== "pending") {
              clearInterval(timer);
              resolve({
                approved: found.status === "approved",
                decidedVia: found.status === "expired" ? "expired" : (found.decidedVia ?? "web"),
              });
            }
          } catch {
            // ignore transient poll error
          }
        }, 1500);
        signal.addEventListener("abort", () => clearInterval(timer));
      })
    );

    // 3. Terminal y/n prompt if interactive
    if (params.promptTerminal) {
      racePromises.push(
        params
          .promptTerminal(
            `Approve [${params.finding.risk}] "${params.finding.action}"? (y/N, or approve in Web UI): `,
            signal
          )
          .then(async (yes) => {
            signal.throwIfAborted();
            const request = apiRequest(`/v1/approvals/${approvalId}/decide`, {
              method: "POST",
              signal,
              body: { decision: yes ? "approved" : "rejected", decidedVia: "cli" },
            });
            if (params.signal) await request;
            else await request.catch(() => {});
            return { approved: yes, decidedVia: "cli" as const };
          })
      );
    }

    return await Promise.race(racePromises);
  } finally {
    clearTimeout(expiry);
    ac.abort();
    (wsHandle as { close: () => void } | null)?.close();
  }
}
