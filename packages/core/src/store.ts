import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { dedupeAndTrimMessages, type ContextMessage } from "./context.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
import {
  ResourceRecordSchema,
  SignedPolicyBundleSchema,
  type DataClass,
  type ResourceRecord,
  type SignedPolicyBundle,
  type UsageRecord,
} from "@aigov/schemas";

export interface StoredMessage {
  id: string;
  session_id: string;
  role: "system" | "user" | "assistant" | "tool";
  model_id: string | null;
  data_class: DataClass;
  /** Redacted/cloud-safe content sent when switching to cloud models. */
  content_safe: string;
  /** Local-only raw content (null if identical to safe or omitted). */
  content_local: string | null;
  created_at: string;
}

export interface SessionRecord {
  id: string;
  task_id: string;
  active_model: string | null;
  rolling_summary: string | null;
  compaction_count: number;
  last_compacted_seq: number;
  created_at: string;
}

/**
 * Local SQLite (WAL) store for canonical sessions, dual-version messages,
 * resources, usage ledger, and cached signed policy bundles.
 */
export class LocalStore {
  private readonly db: DatabaseSyncType;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'in_progress',
        acceptance_criteria TEXT NOT NULL DEFAULT '[]',
        last_verified_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        active_model TEXT,
        rolling_summary TEXT,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        last_compacted_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        model_id TEXT,
        data_class TEXT NOT NULL,
        content_safe TEXT NOT NULL,
        content_local TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS resources (
        resource_id TEXT PRIMARY KEY,
        alias TEXT UNIQUE NOT NULL,
        endpoint_local TEXT,
        json_data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_ledger (
        usage_id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        task_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        account_alias TEXT,
        input_tokens INTEGER NOT NULL,
        cached_input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        token_source TEXT NOT NULL,
        cost_usd REAL,
        cost_source TEXT NOT NULL,
        duration_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS policy_cache (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        bundle_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        approval_class TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolution_note TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  createTaskAndSession(
    title = "Interactive session",
    activeModel?: string,
    acceptanceCriteria: string[] = []
  ): SessionRecord {
    const now = new Date().toISOString();
    const taskId = `tsk_${crypto.randomUUID()}`;
    const sessionId = `ses_${crypto.randomUUID()}`;

    this.db
      .prepare(
        "INSERT INTO tasks (id, title, status, acceptance_criteria, created_at) VALUES (?, ?, 'in_progress', ?, ?)"
      )
      .run(taskId, title, JSON.stringify(acceptanceCriteria), now);
    this.db
      .prepare("INSERT INTO sessions (id, task_id, active_model, created_at) VALUES (?, ?, ?, ?)")
      .run(sessionId, taskId, activeModel ?? null, now);

    return {
      id: sessionId,
      task_id: taskId,
      active_model: activeModel ?? null,
      rolling_summary: null,
      compaction_count: 0,
      last_compacted_seq: 0,
      created_at: now,
    };
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare(
        "SELECT id, task_id, active_model, rolling_summary, compaction_count, last_compacted_seq, created_at FROM sessions WHERE id = ?"
      )
      .get(sessionId) as SessionRecord | undefined;
    return row ?? null;
  }

  listSessions(): SessionRecord[] {
    return this.db
      .prepare(
        "SELECT id, task_id, active_model, rolling_summary, compaction_count, last_compacted_seq, created_at FROM sessions ORDER BY rowid DESC"
      )
      .all() as unknown as SessionRecord[];
  }

  saveSessionCompaction(
    sessionId: string,
    summary: string,
    lastCompactedSeq: number
  ): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET rolling_summary = ?, compaction_count = compaction_count + 1, last_compacted_seq = ?
         WHERE id = ?`
      )
      .run(summary, lastCompactedSeq, sessionId);
  }

  updateSessionModel(sessionId: string, modelTarget: string): void {
    this.db
      .prepare("UPDATE sessions SET active_model = ? WHERE id = ?")
      .run(modelTarget, sessionId);
  }

  appendMessage(input: Omit<StoredMessage, "id" | "created_at">): StoredMessage {
    const msg: StoredMessage = {
      id: `msg_${crypto.randomUUID()}`,
      created_at: new Date().toISOString(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, model_id, data_class, content_safe, content_local, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msg.id,
        msg.session_id,
        msg.role,
        msg.model_id,
        msg.data_class,
        msg.content_safe,
        msg.content_local,
        msg.created_at
      );
    return msg;
  }

  getMessages(sessionId: string): StoredMessage[] {
    return this.db
      .prepare(
        `SELECT id, session_id, role, model_id, data_class, content_safe, content_local, created_at
         FROM messages WHERE session_id = ? ORDER BY rowid ASC`
      )
      .all(sessionId) as unknown as StoredMessage[];
  }

  /**
   * Assemble context messages for a target model kind:
   * - Includes rolling_summary if compacted, plus recent uncompacted messages.
   * - Cloud models ALWAYS receive `content_safe` (never local-only raw text).
   * - Deduplicates system blocks and truncates oversized tool/assistant outputs.
   */
  assembleMessagesForTarget(
    sessionId: string,
    targetKind: "local_llm" | "cloud_model" | "coding_agent"
  ): Array<{ role: StoredMessage["role"]; content: string }> {
    const session = this.getSession(sessionId);
    const rows = this.getMessages(sessionId);
    const recentRows = session
      ? rows.slice(session.last_compacted_seq)
      : rows;

    const assembled: ContextMessage[] = [];
    if (session?.rolling_summary) {
      assembled.push({
        id: "rolling_summary",
        role: "system",
        content: `Rolling Context Summary:\n${session.rolling_summary}`,
      });
    }

    for (const m of recentRows) {
      assembled.push({
        id: m.id,
        role: m.role,
        content:
          targetKind === "local_llm" && m.content_local !== null
            ? m.content_local
            : m.content_safe,
      });
    }

    return dedupeAndTrimMessages(assembled).messages;
  }

  upsertResource(resource: ResourceRecord, endpointLocal?: string): void {
    const validated = ResourceRecordSchema.parse(resource);
    this.db
      .prepare(
        `INSERT INTO resources (resource_id, alias, endpoint_local, json_data, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(resource_id) DO UPDATE SET
           alias = excluded.alias,
           endpoint_local = excluded.endpoint_local,
           json_data = excluded.json_data,
           updated_at = excluded.updated_at`
      )
      .run(
        validated.resource_id,
        validated.alias,
        endpointLocal ?? null,
        JSON.stringify(validated),
        new Date().toISOString()
      );
  }

  listResources(): Array<{ resource: ResourceRecord; endpointLocal: string | null }> {
    const rows = this.db
      .prepare("SELECT json_data, endpoint_local FROM resources ORDER BY alias ASC")
      .all() as Array<{ json_data: string; endpoint_local: string | null }>;
    return rows.map((r) => ({
      resource: ResourceRecordSchema.parse(JSON.parse(r.json_data)),
      endpointLocal: r.endpoint_local,
    }));
  }

  getResourceByAliasOrProvider(
    aliasOrProvider: string
  ): { resource: ResourceRecord; endpointLocal: string | null } | null {
    const all = this.listResources();
    return (
      all.find((r) => r.resource.alias === aliasOrProvider) ??
      all.find((r) => r.resource.provider === aliasOrProvider) ??
      null
    );
  }

  removeResource(alias: string): boolean {
    const res = this.db.prepare("DELETE FROM resources WHERE alias = ?").run(alias);
    return res.changes > 0;
  }

  recordUsage(usage: UsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO usage_ledger (
          usage_id, timestamp, task_id, session_id, attempt_id,
          provider, model, account_alias, input_tokens, cached_input_tokens,
          output_tokens, token_source, cost_usd, cost_source, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        usage.usage_id,
        usage.timestamp,
        usage.task_id,
        usage.session_id,
        usage.attempt_id,
        usage.provider,
        usage.model,
        usage.account_alias,
        usage.input_tokens,
        usage.cached_input_tokens,
        usage.output_tokens,
        usage.token_source,
        usage.cost_usd,
        usage.cost_source,
        usage.duration_ms
      );
  }

  getDailyTokenTotal(datePrefixIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total
         FROM usage_ledger WHERE timestamp LIKE ?`
      )
      .get(`${datePrefixIso}%`) as { total: number };
    return row.total ?? 0;
  }

  summarizeUsageByModel(): Array<{
    provider: string;
    model: string;
    attempts: number;
    input_tokens: number;
    output_tokens: number;
    provider_reported_count: number;
    estimated_count: number;
  }> {
    return this.db
      .prepare(
        `SELECT
           provider,
           model,
           COUNT(*) AS attempts,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           SUM(CASE WHEN token_source = 'provider_reported' THEN 1 ELSE 0 END) AS provider_reported_count,
           SUM(CASE WHEN token_source = 'estimated' THEN 1 ELSE 0 END) AS estimated_count
         FROM usage_ledger
         GROUP BY provider, model
         ORDER BY attempts DESC`
      )
      .all() as Array<{
      provider: string;
      model: string;
      attempts: number;
      input_tokens: number;
      output_tokens: number;
      provider_reported_count: number;
      estimated_count: number;
    }>;
  }

  summarizeUsageByTask() {
    return this.db
      .prepare(
        `SELECT
           t.id AS task_id,
           t.title AS title,
           t.status AS verification_status,
           COUNT(u.usage_id) AS attempts,
           COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
           COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
           CASE WHEN t.status = 'verified'
             THEN COALESCE(SUM(u.input_tokens + u.output_tokens), 0)
             ELSE NULL
           END AS tokens_per_verified_task
         FROM tasks t
         LEFT JOIN usage_ledger u ON u.task_id = t.id
         GROUP BY t.id
         ORDER BY t.rowid DESC`
      )
      .all();
  }

  summarizeUsageByDay() {
    return this.db
      .prepare(
        `SELECT
           substr(timestamp, 1, 10) AS day,
           COUNT(*) AS attempts,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens
         FROM usage_ledger
         GROUP BY substr(timestamp, 1, 10)
         ORDER BY day DESC`
      )
      .all();
  }

  cachePolicyBundle(bundle: SignedPolicyBundle): void {
    const validated = SignedPolicyBundleSchema.parse(bundle);
    this.db
      .prepare(
        `INSERT INTO policy_cache (id, bundle_json, cached_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET bundle_json = excluded.bundle_json, cached_at = excluded.cached_at`
      )
      .run(JSON.stringify(validated), new Date().toISOString());
  }

  getTask(taskId: string): {
    id: string;
    title: string;
    status: "in_progress" | "awaiting_verification" | "verified" | "verification_failed";
    acceptance_criteria: string[];
    last_verified_at: string | null;
    created_at: string;
  } | null {
    const row = this.db
      .prepare(
        "SELECT id, title, status, acceptance_criteria, last_verified_at, created_at FROM tasks WHERE id = ?"
      )
      .get(taskId) as
      | {
          id: string;
          title: string;
          status: "in_progress" | "awaiting_verification" | "verified" | "verification_failed";
          acceptance_criteria: string;
          last_verified_at: string | null;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      ...row,
      acceptance_criteria: JSON.parse(row.acceptance_criteria) as string[],
    };
  }

  listTasks() {
    const rows = this.db
      .prepare(
        "SELECT id, title, status, acceptance_criteria, last_verified_at, created_at FROM tasks ORDER BY rowid DESC"
      )
      .all() as Array<{
      id: string;
      title: string;
      status: string;
      acceptance_criteria: string;
      last_verified_at: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      ...r,
      acceptance_criteria: JSON.parse(r.acceptance_criteria) as string[],
    }));
  }

  /**
   * Agent claims are not evidence (J-001, J-008): claiming completion moves
   * a task to `awaiting_verification`, never `verified`.
   */
  markTaskClaimedComplete(taskId: string): void {
    this.db
      .prepare("UPDATE tasks SET status = 'awaiting_verification' WHERE id = ?")
      .run(taskId);
  }

  updateTaskStatus(
    taskId: string,
    status: "in_progress" | "awaiting_verification" | "verified" | "verification_failed"
  ): void {
    const verifiedAt = status === "verified" ? new Date().toISOString() : null;
    this.db
      .prepare("UPDATE tasks SET status = ?, last_verified_at = COALESCE(?, last_verified_at) WHERE id = ?")
      .run(status, verifiedAt, taskId);
  }

  getCachedPolicyBundle(): SignedPolicyBundle | null {
    const row = this.db
      .prepare("SELECT bundle_json FROM policy_cache WHERE id = 1")
      .get() as { bundle_json: string } | undefined;
    if (!row) return null;
    return SignedPolicyBundleSchema.parse(JSON.parse(row.bundle_json));
  }

  createApproval(opts: {
    approval_class: string;
    description: string;
    session_id?: string | null;
  }): { id: string; status: "pending" } {
    const id = `apr_${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO approvals (id, approval_class, description, status, session_id, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?)`
      )
      .run(id, opts.approval_class, opts.description, opts.session_id ?? null, new Date().toISOString());
    return { id, status: "pending" };
  }

  resolveApproval(
    id: string,
    decision: "approved" | "denied",
    note?: string
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE approvals SET status = ?, resolved_at = ?, resolution_note = ?
         WHERE id = ? AND status = 'pending'`
      )
      .run(decision, new Date().toISOString(), note ?? null, id);
    return res.changes > 0;
  }

  listApprovals(status?: string): Array<{
    id: string;
    approval_class: string;
    description: string;
    status: string;
    session_id: string | null;
    created_at: string;
    resolved_at: string | null;
  }> {
    if (status) {
      return this.db
        .prepare("SELECT * FROM approvals WHERE status = ? ORDER BY rowid DESC")
        .all(status) as Array<{
        id: string;
        approval_class: string;
        description: string;
        status: string;
        session_id: string | null;
        created_at: string;
        resolved_at: string | null;
      }>;
    }
    return this.db
      .prepare("SELECT * FROM approvals ORDER BY rowid DESC")
      .all() as Array<{
      id: string;
      approval_class: string;
      description: string;
      status: string;
      session_id: string | null;
      created_at: string;
      resolved_at: string | null;
    }>;
  }
}
