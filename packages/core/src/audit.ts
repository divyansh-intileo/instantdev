import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AuditEventSchema, type AuditEvent } from "@aigov/schemas";

export const GENESIS_HASH = "0".repeat(64);

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function computeRecordHash(event: Omit<AuditEvent, "record_hash">): string {
  const canonical = JSON.stringify({
    id: event.id,
    seq: event.seq,
    timestamp: event.timestamp,
    prev_hash: event.prev_hash,
    event_type: event.event_type,
    actor: event.actor,
    source: event.source,
    task_id: event.task_id,
    session_id: event.session_id,
    attempt_id: event.attempt_id,
    provider_version: event.provider_version,
    payload_hash: event.payload_hash,
    findings: event.findings,
  });
  return sha256Hex(canonical);
}

export interface AppendAuditInput {
  event_type: AuditEvent["event_type"];
  actor: string;
  source: string;
  task_id?: string | null;
  session_id?: string | null;
  attempt_id?: string | null;
  provider_version?: string | null;
  payload: unknown;
  findings?: string[];
}

export interface AuditVerifyResult {
  valid: boolean;
  count: number;
  error?: string;
  failedSeq?: number;
}

export interface SignedAuditCheckpoint {
  checkpoint_id: string;
  key_id: string;
  timestamp: string;
  count: number;
  head_seq: number;
  head_hash: string;
  signature: string;
}

/**
 * Append-only, hash-chained JSONL audit log.
 * Privacy by default: stores `payload_hash` and `findings`, never raw prompt text.
 */
export class AuditLog {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  readAll(): AuditEvent[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    return lines.map((line) => AuditEventSchema.parse(JSON.parse(line)));
  }

  append(input: AppendAuditInput): AuditEvent {
    const existing = this.readAll();
    const last = existing.at(-1);
    const seq = last ? last.seq + 1 : 0;
    const prev_hash = last ? last.record_hash : GENESIS_HASH;

    const unsigned: Omit<AuditEvent, "record_hash"> = {
      id: `evt_${crypto.randomUUID()}`,
      seq,
      timestamp: new Date().toISOString(),
      prev_hash,
      event_type: input.event_type,
      actor: input.actor,
      source: input.source,
      task_id: input.task_id ?? null,
      session_id: input.session_id ?? null,
      attempt_id: input.attempt_id ?? null,
      provider_version: input.provider_version ?? null,
      payload_hash: sha256Hex(JSON.stringify(input.payload ?? {})),
      findings: input.findings ?? [],
    };

    const record: AuditEvent = {
      ...unsigned,
      record_hash: computeRecordHash(unsigned),
    };

    fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      flag: "a",
    });
    return record;
  }

  tail(limit = 20): AuditEvent[] {
    const all = this.readAll();
    return all.slice(-Math.max(0, limit));
  }

  findByIdOrSession(id: string): AuditEvent[] {
    return this.readAll().filter(
      (e) => e.id === id || e.session_id === id || e.task_id === id
    );
  }

  verify(): AuditVerifyResult {
    if (!fs.existsSync(this.filePath)) {
      return { valid: true, count: 0 };
    }

    const raw = fs.readFileSync(this.filePath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    let expectedPrev = GENESIS_HASH;

    for (let i = 0; i < lines.length; i++) {
      let parsed: AuditEvent;
      try {
        parsed = AuditEventSchema.parse(JSON.parse(lines[i]!));
      } catch (err) {
        return {
          valid: false,
          count: lines.length,
          failedSeq: i,
          error: `Invalid JSON/schema at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (parsed.seq !== i) {
        return {
          valid: false,
          count: lines.length,
          failedSeq: i,
          error: `Sequence mismatch at index ${i}: expected seq ${i}, got ${parsed.seq}`,
        };
      }

      if (parsed.prev_hash !== expectedPrev) {
        return {
          valid: false,
          count: lines.length,
          failedSeq: parsed.seq,
          error: `Hash chain broken at seq ${parsed.seq}: prev_hash mismatch`,
        };
      }

      const { record_hash, ...unsigned } = parsed;
      const expectedHash = computeRecordHash(unsigned);
      if (record_hash !== expectedHash) {
        return {
          valid: false,
          count: lines.length,
          failedSeq: parsed.seq,
          error: `Tamper detected at seq ${parsed.seq}: record_hash mismatch`,
        };
      }

      expectedPrev = record_hash;
    }

    return { valid: true, count: lines.length };
  }

  /**
   * Create an Ed25519-signed checkpoint over the current audit chain head (R4).
   */
  createSignedCheckpoint(privateKeyPem: string, keyId: string): SignedAuditCheckpoint {
    const verifyRes = this.verify();
    if (!verifyRes.valid) {
      throw new Error(`Cannot checkpoint invalid audit log: ${verifyRes.error}`);
    }
    const all = this.readAll();
    const head = all.at(-1);
    const unsigned = {
      checkpoint_id: `chk_${crypto.randomUUID()}`,
      key_id: keyId,
      timestamp: new Date().toISOString(),
      count: all.length,
      head_seq: head ? head.seq : -1,
      head_hash: head ? head.record_hash : GENESIS_HASH,
    };
    const sig = crypto
      .sign(null, Buffer.from(JSON.stringify(unsigned), "utf8"), privateKeyPem)
      .toString("base64url");
    return { ...unsigned, signature: sig };
  }

  /**
   * Verify an Ed25519-signed checkpoint and confirm the log contains that head hash.
   */
  verifyCheckpoint(checkpoint: SignedAuditCheckpoint, publicKeyPem: string): boolean {
    const { signature, ...unsigned } = checkpoint;
    const sigOk = crypto.verify(
      null,
      Buffer.from(JSON.stringify(unsigned), "utf8"),
      publicKeyPem,
      Buffer.from(signature, "base64url")
    );
    if (!sigOk) return false;
    const all = this.readAll();
    if (checkpoint.head_seq === -1) return true;
    const eventAtSeq = all[checkpoint.head_seq];
    return Boolean(eventAtSeq && eventAtSeq.record_hash === checkpoint.head_hash);
  }
}
