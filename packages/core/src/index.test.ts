import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog, LocalStore } from "./index.js";

describe("@aigov/core", () => {
  it("writes hash-chained audit logs and detects tampering/truncation", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aigov-audit-"));
    const logPath = path.join(tmpDir, "audit.jsonl");
    const log = new AuditLog(logPath);

    log.append({
      event_type: "session.start",
      actor: "usr_1",
      source: "cli",
      payload: { session_id: "ses_1" },
    });
    log.append({
      event_type: "request.evaluated",
      actor: "usr_1",
      source: "cli",
      payload: { decision: "allow" },
      findings: [],
    });

    expect(log.verify()).toEqual({ valid: true, count: 2 });

    // Tamper with 1 byte on the second line
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    lines[1] = lines[1]!.replace("request.evaluated", "request.tampered!");
    fs.writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");

    const res = log.verify();
    expect(res.valid).toBe(false);
    expect(res.failedSeq).toBe(1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces dual-version messages so cloud targets only see content_safe", () => {
    const store = new LocalStore(":memory:");
    const session = store.createTaskAndSession("Test dual-version");

    store.appendMessage({
      session_id: session.id,
      role: "user",
      model_id: null,
      data_class: "financial",
      content_safe: "My card is [REDACTED_CARD]",
      content_local: "My card is 4111111111111111",
    });

    const forLocal = store.assembleMessagesForTarget(session.id, "local_llm");
    const forCloud = store.assembleMessagesForTarget(session.id, "cloud_model");

    expect(forLocal[0]?.content).toBe("My card is 4111111111111111");
    expect(forCloud[0]?.content).toBe("My card is [REDACTED_CARD]");

    store.close();
  });

  it("creates and verifies Ed25519-signed audit checkpoints", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aigov-chk-"));
    const log = new AuditLog(path.join(tmpDir, "audit.jsonl"));
    log.append({
      event_type: "session.start",
      actor: "usr_1",
      source: "cli",
      payload: { ok: true },
    });

    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const chk = log.createSignedCheckpoint(privPem, "key_2026");
    expect(log.verifyCheckpoint(chk, pubPem)).toBe(true);

    // Tampered checkpoint fails verification
    expect(
      log.verifyCheckpoint({ ...chk, head_hash: "f".repeat(64) }, pubPem)
    ).toBe(false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
