import { AuditLogModel } from "../db/models.js";
import { sha256Hex } from "./crypto.js";

export async function recordAudit(params: {
  orgId: string;
  actor: string;
  action: string;
  resource: string;
  ip?: string;
  outcome: "allow" | "deny" | "success" | "failure";
}): Promise<void> {
  const at = new Date();
  const hash = sha256Hex(
    `${params.orgId}|${params.actor}|${params.action}|${params.resource}|${params.outcome}|${at.toISOString()}`
  );
  await AuditLogModel.create({
    orgId: params.orgId,
    actor: params.actor,
    action: params.action,
    resource: params.resource,
    ip: params.ip ?? "",
    outcome: params.outcome,
    hash,
    at,
  });
}
