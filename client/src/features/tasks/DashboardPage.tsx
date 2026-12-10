import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Check,
  ChevronRight,
  Coins,
  Copy,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { Link } from "react-router-dom";
import { apiFetch } from "../../lib/api.ts";

export function DashboardPage() {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [copied, setCopied] = useState(false);

  const tasksQ = useQuery({
    queryKey: ["tasks"],
    queryFn: () =>
      apiFetch<{
        tasks: Array<{
          id: string;
          title: string;
          status: string;
          lastSeq: number;
          updatedAt: string;
        }>;
      }>("/v1/tasks"),
    refetchInterval: 5000,
  });

  const approvalsQ = useQuery({
    queryKey: ["approvals", "pending"],
    queryFn: () =>
      apiFetch<{ approvals: Array<{ id: string; action: string; risk: string }> }>(
        "/v1/approvals?status=pending"
      ),
  });

  const usageQ = useQuery({
    queryKey: ["usage"],
    queryFn: () =>
      apiFetch<{
        totals: {
          tokensIn: number;
          tokensOut: number;
          costUsd: number;
          savedCacheHits: number;
          savedContextPruning: number;
          savedRollover: number;
        };
      }>("/v1/usage"),
  });

  const devicesQ = useQuery({
    queryKey: ["devices"],
    queryFn: () =>
      apiFetch<{ devices: Array<{ id: string; revokedAt: string | null }> }>("/v1/devices"),
  });

  const activeDevices = (devicesQ.data?.devices ?? []).filter((d) => !d.revokedAt);
  const totals = usageQ.data?.totals;
  const totalSaved =
    (totals?.savedCacheHits ?? 0) +
    (totals?.savedContextPruning ?? 0) +
    (totals?.savedRollover ?? 0);

  const installBlock = `curl -fsSL ${window.location.origin}/install.sh | sh\ninstantdev`;

  function copyInstall() {
    void navigator.clipboard.writeText(installBlock);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  const filteredTasks = (tasksQ.data?.tasks ?? []).filter((t) => {
    const matchesSearch = t.title.toLowerCase().includes(search.toLowerCase());
    const matchesStatus = statusFilter === "all" || t.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  return (
    <div style={{ display: "grid", gap: 20 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700, letterSpacing: "-0.02em" }}>
            Control Plane
          </h1>
          <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 4 }}>
            Monitor live CLI runs, approvals, and token savings across your org.
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Link to="/onboarding" className="btn secondary">
            <Sparkles size={14} /> Setup Wizard
          </Link>
        </div>
      </div>

      {devicesQ.isSuccess && activeDevices.length === 0 && (
        <div
          className="card"
          style={{
            borderColor: "rgba(245, 158, 11, 0.4)",
            background: "linear-gradient(135deg, rgba(245, 158, 11, 0.08), rgba(99, 102, 241, 0.06))",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
              <Terminal size={16} color="var(--warn)" />
              Connect your laptop CLI to start running governed prompts
            </div>
            <button className="btn secondary sm" onClick={copyInstall}>
              {copied ? <Check size={13} color="var(--success)" /> : <Copy size={13} />}
              {copied ? "Copied" : "Copy commands"}
            </button>
          </div>
          <pre
            style={{
              margin: 0,
              padding: 12,
              borderRadius: 8,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              fontSize: 12,
              overflowX: "auto",
            }}
          >
            {installBlock}
          </pre>
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 14 }}>
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", fontSize: 12 }}>
            <span>Total Tasks</span>
            <Activity size={15} color="#818cf8" />
          </div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 8 }}>
            {tasksQ.data?.tasks.length ?? 0}
          </div>
          <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 4 }}>
            {activeDevices.length} active CLI device(s)
          </div>
        </div>

        <Link to="/approvals" className="card interactive">
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", fontSize: 12 }}>
            <span>Approvals Waiting</span>
            <ShieldAlert size={15} color="var(--warn)" />
          </div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 8 }}>
            {approvalsQ.data?.approvals.length ?? 0}
          </div>
          <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 4 }}>
            Human-in-the-loop gate
          </div>
        </Link>

        <Link to="/usage" className="card interactive">
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", fontSize: 12 }}>
            <span>Spend (USD)</span>
            <Coins size={15} color="#38bdf8" />
          </div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 8 }}>
            ${(totals?.costUsd ?? 0).toFixed(4)}
          </div>
          <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 4 }}>
            {((totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0)).toLocaleString()} tokens used
          </div>
        </Link>

        <Link to="/usage" className="card interactive">
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--muted)", fontSize: 12 }}>
            <span>Tokens Saved</span>
            <Zap size={15} color="var(--success)" />
          </div>
          <div style={{ fontSize: 26, fontWeight: 700, marginTop: 8, color: "#6ee7b7" }}>
            {totalSaved.toLocaleString()}
          </div>
          <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 4 }}>
            Cache + pruning + rollover
          </div>
        </Link>
      </div>

      <div className="card">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
            marginBottom: 14,
            flexWrap: "wrap",
          }}
        >
          <h3 style={{ margin: 0, fontSize: 15 }}>Recent Tasks</h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flex: 1, maxWidth: 480 }}>
            <div style={{ position: "relative", flex: 1 }}>
              <Search
                size={14}
                color="var(--muted)"
                style={{ position: "absolute", left: 10, top: 10 }}
              />
              <input
                className="input"
                placeholder="Search tasks..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ paddingLeft: 30 }}
              />
            </div>
            <select
              className="select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              style={{ width: 160 }}
            >
              <option value="all">All statuses</option>
              <option value="running">Running</option>
              <option value="awaiting_approval">Awaiting approval</option>
              <option value="verified">Verified</option>
              <option value="failed">Failed</option>
            </select>
          </div>
        </div>

        {filteredTasks.length === 0 ? (
          <div style={{ color: "var(--muted)", fontSize: 13, padding: "24px 0", textAlign: "center" }}>
            No matching tasks. Run <code>instantdev</code> in your repo to start a governed task.
          </div>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {filteredTasks.map((t) => (
              <Link
                key={t.id}
                to={`/tasks/${t.id}`}
                className="card interactive"
                style={{
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  {t.status === "running" && <span className="live-dot" />}
                  <div>
                    <div style={{ fontWeight: 500, fontSize: 14 }}>{t.title}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>
                      <code>{t.id.slice(-8)}</code> · {t.lastSeq} events · updated{" "}
                      {new Date(t.updatedAt).toLocaleString()}
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span className={`badge ${t.status}`}>{t.status}</span>
                  <ChevronRight size={15} color="var(--muted)" />
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
