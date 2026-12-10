import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog } from "./audit.js";
import { LocalStore } from "./store.js";
import {
  fileArtefactCheck,
  runIndependentVerification,
} from "./verification.js";

describe("@aigov/core governed task verification", () => {
  it("never marks a claimed-complete task as verified without independent checks (J-001, J-008)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aigov-verify-"));
    const store = new LocalStore(":memory:");
    const audit = new AuditLog(path.join(tmpDir, "audit.jsonl"));

    const session = store.createTaskAndSession(
      "Generate output file",
      "ollama:llama3.1:8b",
      ["Output file exists"]
    );

    // Agent claims completion
    store.markTaskClaimedComplete(session.task_id);
    expect(store.getTask(session.task_id)?.status).toBe("awaiting_verification");

    // False-completion negative test: verification with no checks or missing file fails
    const missingFile = path.join(tmpDir, "missing.txt");
    const failReport = await runIndependentVerification({
      store,
      audit,
      taskId: session.task_id,
      actor: "verifier",
      checks: [fileArtefactCheck(missingFile)],
    });
    expect(failReport.verified).toBe(false);
    expect(store.getTask(session.task_id)?.status).toBe("verification_failed");

    // Now create the artefact and re-verify
    fs.writeFileSync(missingFile, "verified content", "utf8");
    const passReport = await runIndependentVerification({
      store,
      audit,
      taskId: session.task_id,
      actor: "verifier",
      checks: [fileArtefactCheck(missingFile)],
    });
    expect(passReport.verified).toBe(true);
    expect(store.getTask(session.task_id)?.status).toBe("verified");
    expect(audit.verify().valid).toBe(true);

    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
