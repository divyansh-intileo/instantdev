import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  CheckCircle2,
  Cpu,
  FileCode2,
  GitBranch,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  Square,
  Zap,
} from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { apiFetch } from "../../lib/api.ts";
import { useTaskLiveEvents, type TimelineEvent } from "../../lib/ws.ts";

function eventIcon(type: string) {
  if (type === "cache.hit") return <Zap size={14} color="var(--success)" />;
  if (type === "model.selected" || type === "model.switched") return <Cpu size={14} color="#818cf8" />;
  if (type === "approval.requested") return <ShieldAlert size={14} color="var(--warn)" />;
  if (type === "verify.result" || type === "prompt.completed")
    return <CheckCircle2 size={14} color="var(--success)" />;
  if (type.startsWith("file.")) return <FileCode2 size={14} color="#38bdf8" />;
  return <GitBranch size={14} color="var(--muted)" />;
}

export function TaskDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);

  const taskQ = useQuery({
    queryKey: ["task", id],
    queryFn: () =>
      apiFetch<{
        task: { id: string; title: string; status: string; lastSeq: number };
        events: TimelineEvent[];
      }>(`/v1/tasks/${id}`),
    enabled: Boolean(id),
  });

  const changesQ = useQuery({
    queryKey: ["task-changes", id],
    queryFn: () =>
      apiFetch<{
        byPrompt: Array<{
          promptId: string;
          seq: number;
          textMasked: string;
          rolledBackAt: string | null;
          files: Array<{ path: string; status: string; add: number; del: number }>;
        }>;
      }>(`/v1/tasks/${id}/changes?groupBy=prompt`),
    enabled: Boolean(id),
  });

  const usageQ = useQuery({
    queryKey: ["task-usage", id],
    queryFn: () =>
      apiFetch<{ costUsd: number; tokensIn: number; tokensOut: number; savedTokens: number }>(
        `/v1/usage/tasks/${id}`
      ),
    enabled: Boolean(id),
  });

  const events = useTaskLiveEvents(id, taskQ.data?.events ?? []);

  const cmdMutation = useMutation({
    mutationFn: (type: "pause" | "resume" | "cancel") =>
      apiFetch(`/v1/tasks/${id}/commands`, { method: "POST", body: { type, payload: {} } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["task", id] }),
  });

  const rollbackMutation = useMutation({
    mutationFn: (promptId: string) =>
      apiFetch(`/v1/tasks/${id}/prompts/${promptId}/rollback`, { method: "POST" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["task-changes", id] }),
  });

  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div>
        <Link to="/" style={{ fontSize: 12, color: "var(--muted)", display: "inline-flex", alignItems: "center", gap: 4 }}>
          <ArrowLeft size={13} /> Back to Control Plane
        </Link>
      </div>

      <div
        className="card"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>{taskQ.data?.task.title ?? "Task"}</h2>
            <span className={`badge ${taskQ.data?.task.status ?? ""}`}>
              {taskQ.data?.task.status === "running" && <span className="live-dot" />}
              {taskQ.data?.task.status}
            </span>
          </div>
          <div style={{ marginTop: 8, display: "flex", gap: 16, fontSize: 12, color: "var(--muted)" }}>
            <span>
              Cost: <strong style={{ color: "var(--text)" }}>${(usageQ.data?.costUsd ?? 0).toFixed(4)}</strong>
            </span>
            <span>
              Tokens used:{" "}
              <strong style={{ color: "var(--text)" }}>
                {((usageQ.data?.tokensIn ?? 0) + (usageQ.data?.tokensOut ?? 0)).toLocaleString()}
              </strong>
            </span>
            <span>
              Tokens saved:{" "}
              <strong style={{ color: "#6ee7b7" }}>{(usageQ.data?.savedTokens ?? 0).toLocaleString()}</strong>
            </span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn secondary sm" onClick={() => cmdMutation.mutate("pause")}>
            <Pause size={13} /> Pause
          </button>
          <button className="btn secondary sm" onClick={() => cmdMutation.mutate("resume")}>
            <Play size={13} /> Resume
          </button>
          <button className="btn danger sm" onClick={() => cmdMutation.mutate("cancel")}>
            <Square size={13} /> Cancel
          </button>
        </div>
      </div>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Live Activity Timeline</h3>
          <span className="badge running">
            <span className="live-dot" /> WebSocket synced ({events.length})
          </span>
        </div>
        <div style={{ display: "grid", gap: 8 }}>
          {events.map((ev) => (
            <div
              key={ev.seq}
              onClick={() => setExpandedSeq(expandedSeq === ev.seq ? null : ev.seq)}
              style={{
                padding: "10px 12px",
                borderLeft: "3px solid var(--accent)",
                background: "var(--bg-elevated)",
                borderRadius: 6,
                cursor: "pointer",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {eventIcon(ev.type)}
                  <strong style={{ fontSize: 13 }}>{ev.summary?.text ?? ev.type}</strong>
                </div>
                <span style={{ fontSize: 11, color: "var(--muted)" }}>
                  #{ev.seq} · {new Date(ev.at).toLocaleTimeString()}
                </span>
              </div>
              {ev.summary?.why && (
                <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 4, paddingLeft: 22 }}>
                  Why: {ev.summary.why}
                </div>
              )}
              {expandedSeq === ev.seq && (
                <pre
                  style={{
                    marginTop: 8,
                    marginBottom: 0,
                    padding: 8,
                    borderRadius: 6,
                    background: "var(--bg)",
                    fontSize: 11,
                    overflowX: "auto",
                  }}
                >
                  {JSON.stringify(ev.payload, null, 2)}
                </pre>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 15 }}>Changes by Prompt</h3>
        {(changesQ.data?.byPrompt.length ?? 0) === 0 ? (
          <div style={{ color: "var(--muted)", fontSize: 13 }}>No file changes recorded yet.</div>
        ) : (
          <div style={{ display: "grid", gap: 12 }}>
            {changesQ.data?.byPrompt.map((p) => (
              <div
                key={p.promptId}
                style={{
                  border: "1px solid var(--border)",
                  background: "var(--bg-elevated)",
                  borderRadius: 8,
                  padding: 14,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                  <div style={{ fontSize: 13 }}>
                    <span className="badge" style={{ marginRight: 8 }}>Prompt #{p.seq}</span>
                    {p.textMasked}
                  </div>
                  {p.rolledBackAt ? (
                    <span className="badge">Rolled back</span>
                  ) : (
                    <button
                      className="btn secondary sm"
                      onClick={() => rollbackMutation.mutate(p.promptId)}
                    >
                      <RotateCcw size={12} /> Rollback
                    </button>
                  )}
                </div>
                {p.files.length > 0 && (
                  <div style={{ marginTop: 10, display: "grid", gap: 4 }}>
                    {p.files.map((f) => (
                      <div
                        key={f.path}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          fontSize: 12,
                          padding: "4px 8px",
                          background: "var(--bg)",
                          borderRadius: 4,
                        }}
                      >
                        <code>{f.path}</code>
                        <span>
                          <span style={{ color: "var(--muted)", marginRight: 8 }}>{f.status}</span>
                          <span style={{ color: "#6ee7b7" }}>+{f.add}</span>{" "}
                          <span style={{ color: "#fca5a5" }}>-{f.del}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
