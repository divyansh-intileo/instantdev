import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ShieldAlert, X } from "lucide-react";
import { Link } from "react-router-dom";
import { apiFetch } from "../../lib/api.ts";

export function ApprovalsPage() {
  const qc = useQueryClient();
  const [filter, setFilter] = useState<"all" | "pending" | "approved" | "rejected">("all");

  const q = useQuery({
    queryKey: ["approvals"],
    queryFn: () =>
      apiFetch<{
        approvals: Array<{
          id: string;
          taskId: string;
          action: string;
          risk: string;
          status: string;
          decidedVia?: string;
          createdAt?: string;
        }>;
      }>("/v1/approvals"),
    refetchInterval: 5000,
  });

  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: "approved" | "rejected" }) =>
      apiFetch(`/v1/approvals/${id}/decide`, {
        method: "POST",
        body: { decision, decidedVia: "web" },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["approvals"] });
      void qc.invalidateQueries({ queryKey: ["approvals", "pending-count"] });
    },
  });

  const items = (q.data?.approvals ?? []).filter(
    (a) => filter === "all" || a.status === filter
  );

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Human Approvals</h1>
          <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 4 }}>
            First answer wins across CLI and Web UI. Timeouts auto-reject.
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {(["all", "pending", "approved", "rejected"] as const).map((tab) => (
            <button
              key={tab}
              className={`btn sm ${filter === tab ? "" : "secondary"}`}
              onClick={() => setFilter(tab)}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      <div className="card">
        {items.length === 0 ? (
          <div style={{ color: "var(--muted)", fontSize: 13, textAlign: "center", padding: "24px 0" }}>
            No {filter === "all" ? "" : filter} approvals.
          </div>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {items.map((a) => (
              <div
                key={a.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  border: "1px solid var(--border)",
                  background: "var(--bg-elevated)",
                  padding: 14,
                  borderRadius: 10,
                }}
              >
                <div style={{ display: "grid", gap: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <ShieldAlert size={15} color="var(--warn)" />
                    <strong style={{ fontSize: 14 }}>{a.action}</strong>
                    <span className="badge">{a.risk}</span>
                    <span className={`badge ${a.status}`}>{a.status}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>
                    Task:{" "}
                    <Link to={`/tasks/${a.taskId}`} style={{ color: "#818cf8" }}>
                      {a.taskId.slice(-8)}
                    </Link>
                    {a.decidedVia ? ` · decided via ${a.decidedVia}` : ""}
                  </div>
                </div>
                {a.status === "pending" && (
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      className="btn success sm"
                      onClick={() => decide.mutate({ id: a.id, decision: "approved" })}
                    >
                      <Check size={13} /> Approve
                    </button>
                    <button
                      className="btn danger sm"
                      onClick={() => decide.mutate({ id: a.id, decision: "rejected" })}
                    >
                      <X size={13} /> Reject
                    </button>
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
