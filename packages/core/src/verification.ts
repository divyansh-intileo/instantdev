import crypto from "node:crypto";
import fs from "node:fs";
import type { AuditLog } from "./audit.js";
import type { LocalStore } from "./store.js";

export interface VerificationCheckInput {
  criterion: string;
  check: () => Promise<{ passed: boolean; detail: string }> | { passed: boolean; detail: string };
}

export interface VerificationReport {
  task_id: string;
  verified: boolean;
  results: Array<{
    criterion: string;
    passed: boolean;
    detail: string;
  }>;
  audit_event_id: string;
}

/**
 * Independent post-switch / post-task verification (J-001, J-006, J-008).
 * Agent claims are never accepted as evidence; each criterion is checked
 * independently and logged to the hash-chained audit log.
 */
export async function runIndependentVerification(opts: {
  store: LocalStore;
  audit: AuditLog;
  taskId: string;
  actor: string;
  checks: VerificationCheckInput[];
}): Promise<VerificationReport> {
  const task = opts.store.getTask(opts.taskId);
  if (!task) {
    throw new Error(`Task "${opts.taskId}" not found.`);
  }

  if (opts.checks.length === 0) {
    opts.store.updateTaskStatus(opts.taskId, "verification_failed");
    const evt = opts.audit.append({
      event_type: "verification.result",
      actor: opts.actor,
      source: "independent-verifier",
      task_id: opts.taskId,
      payload: { verified: false, reason: "No independent checks provided" },
      findings: ["insufficient_evidence"],
    });
    return {
      task_id: opts.taskId,
      verified: false,
      results: [],
      audit_event_id: evt.id,
    };
  }

  const results: VerificationReport["results"] = [];
  for (const item of opts.checks) {
    const outcome = await item.check();
    results.push({
      criterion: item.criterion,
      passed: outcome.passed,
      detail: outcome.detail,
    });
  }

  const allPassed = results.every((r) => r.passed);
  opts.store.updateTaskStatus(
    opts.taskId,
    allPassed ? "verified" : "verification_failed"
  );

  const evt = opts.audit.append({
    event_type: "verification.result",
    actor: opts.actor,
    source: "independent-verifier",
    task_id: opts.taskId,
    payload: {
      verified: allPassed,
      passed_count: results.filter((r) => r.passed).length,
      total_count: results.length,
    },
    findings: allPassed ? [] : ["verification_failed"],
  });

  return {
    task_id: opts.taskId,
    verified: allPassed,
    results,
    audit_event_id: evt.id,
  };
}

/**
 * Helper to verify an artefact file exists and optionally matches an expected SHA-256.
 */
export function fileArtefactCheck(
  filePath: string,
  expectedSha256?: string
): VerificationCheckInput {
  return {
    criterion: `Artefact exists: ${filePath}`,
    check: () => {
      if (!fs.existsSync(filePath)) {
        return { passed: false, detail: `Missing file: ${filePath}` };
      }
      if (expectedSha256) {
        const hash = crypto
          .createHash("sha256")
          .update(fs.readFileSync(filePath))
          .digest("hex");
        if (hash !== expectedSha256) {
          return {
            passed: false,
            detail: `SHA-256 mismatch: expected ${expectedSha256}, got ${hash}`,
          };
        }
      }
      return { passed: true, detail: "File verified" };
    },
  };
}
