import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Laptop, Shield, Trash2, UserPlus, Users } from "lucide-react";
import { apiFetch } from "../../lib/api.ts";

type Tab = "devices" | "team" | "policies" | "audit";

export function SettingsPage() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("devices");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("developer");
  const [inviteMsg, setInviteMsg] = useState<string | null>(null);
  const [newModel, setNewModel] = useState("");

  const meQ = useQuery({
    queryKey: ["me"],
    queryFn: () => apiFetch<{ org: { id: string; name: string } }>("/v1/auth/me"),
  });

  const devicesQ = useQuery({
    queryKey: ["devices"],
    queryFn: () =>
      apiFetch<{
        devices: Array<{
          id: string;
          name: string;
          os: string;
          lastSeenAt: string;
          revokedAt: string | null;
        }>;
      }>("/v1/devices"),
  });

  const membersQ = useQuery({
    queryKey: ["memberships"],
    queryFn: () =>
      apiFetch<{
        memberships: Array<{ id: string; email?: string; name?: string; role: string }>;
      }>("/v1/memberships"),
    enabled: tab === "team",
  });

  const policiesQ = useQuery({
    queryKey: ["policies"],
    queryFn: () =>
      apiFetch<{
        policies: Array<{
          _id: string;
          scope: string;
          version: number;
          rules: {
            allowedModels: string[];
            maxTokensPerPrompt: number;
            maxCostUsdPerTask: number;
            allowResponseCache: boolean;
          };
        }>;
      }>("/v1/policies"),
    enabled: tab === "policies",
  });

  const auditQ = useQuery({
    queryKey: ["audit"],
    queryFn: () =>
      apiFetch<{
        logs: Array<{
          _id: string;
          actor: string;
          action: string;
          resource: string;
          outcome: string;
          at: string;
        }>;
      }>("/v1/audit"),
    enabled: tab === "audit",
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/devices/${id}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["devices"] }),
  });

  const roleMutation = useMutation({
    mutationFn: ({ id, role }: { id: string; role: string }) =>
      apiFetch(`/v1/memberships/${id}`, { method: "PATCH", body: { role } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["memberships"] }),
  });

  const policyMutation = useMutation({
    mutationFn: (rules: Record<string, unknown>) =>
      apiFetch("/v1/policies", { method: "PUT", body: { scope: "org", rules } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["policies"] }),
  });

  async function sendInvite() {
    if (!inviteEmail || !meQ.data?.org?.id) return;
    setInviteMsg(null);
    const res = await apiFetch<{ token: string }>(`/v1/orgs/${meQ.data.org.id}/invites`, {
      method: "POST",
      body: { email: inviteEmail, role: inviteRole, teamIds: [] },
    });
    setInviteEmail("");
    setInviteMsg(`Invite created! Token: ${res.token}`);
  }

  const latestPolicy = policiesQ.data?.policies[0];

  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Admin & Settings</h1>
          <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 4 }}>
            Manage CLI devices, team RBAC roles, model policies, and audit logs.
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {(
            [
              ["devices", "Devices"],
              ["team", "Team & RBAC"],
              ["policies", "Policies"],
              ["audit", "Audit Log"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              className={`btn sm ${tab === key ? "" : "secondary"}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === "devices" && (
        <div className="card">
          <h3 style={{ marginTop: 0, fontSize: 15 }}>Connected CLI Devices</h3>
          <div style={{ display: "grid", gap: 10 }}>
            {(devicesQ.data?.devices ?? []).length === 0 ? (
              <div style={{ color: "var(--muted)", fontSize: 13 }}>No devices authorized yet.</div>
            ) : (
              devicesQ.data?.devices.map((d) => (
                <div
                  key={d.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    border: "1px solid var(--border)",
                    background: "var(--bg-elevated)",
                    padding: 12,
                    borderRadius: 8,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <Laptop size={16} color="#818cf8" />
                    <div>
                      <div style={{ fontWeight: 500, fontSize: 14 }}>
                        {d.name} <span className="badge">{d.os}</span>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--muted)" }}>
                        Last seen: {new Date(d.lastSeenAt).toLocaleString()}
                      </div>
                    </div>
                  </div>
                  {d.revokedAt ? (
                    <span className="badge revoked">Revoked</span>
                  ) : (
                    <button className="btn danger sm" onClick={() => revokeMutation.mutate(d.id)}>
                      <Trash2 size={13} /> Revoke
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === "team" && (
        <div style={{ display: "grid", gap: 14 }}>
          <div className="card">
            <h3 style={{ marginTop: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
              <UserPlus size={15} /> Invite Teammate
            </h3>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input
                className="input"
                placeholder="teammate@company.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                style={{ flex: 1, minWidth: 220 }}
              />
              <select
                className="select"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value)}
                style={{ width: 150 }}
              >
                <option value="admin">admin</option>
                <option value="team_lead">team_lead</option>
                <option value="developer">developer</option>
                <option value="auditor">auditor</option>
                <option value="viewer">viewer</option>
              </select>
              <button className="btn" onClick={() => void sendInvite()}>
                Send Invite
              </button>
            </div>
            {inviteMsg && (
              <div style={{ marginTop: 8, fontSize: 12, color: "#6ee7b7" }}>{inviteMsg}</div>
            )}
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
              <Users size={15} /> Members & RBAC Roles
            </h3>
            <div style={{ display: "grid", gap: 8 }}>
              {membersQ.data?.memberships.map((m) => (
                <div
                  key={m.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: 10,
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    background: "var(--bg-elevated)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 500, fontSize: 13 }}>{m.name ?? m.email}</div>
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>{m.email}</div>
                  </div>
                  <select
                    className="select"
                    value={m.role}
                    onChange={(e) => roleMutation.mutate({ id: m.id, role: e.target.value })}
                    style={{ width: 140 }}
                  >
                    {["owner", "admin", "team_lead", "developer", "auditor", "viewer"].map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === "policies" && latestPolicy && (
        <div className="card" style={{ display: "grid", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ margin: 0, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
              <Shield size={15} color="#818cf8" /> Organization Policy (v{latestPolicy.version})
            </h3>
            <span className="badge active">
              Response Cache: {latestPolicy.rules.allowResponseCache ? "Enabled" : "Disabled"}
            </span>
          </div>

          <div>
            <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 8 }}>Allowed Models</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
              {latestPolicy.rules.allowedModels.map((m) => (
                <span key={m} className="badge">
                  <code>{m}</code>
                </span>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                className="input"
                placeholder="Add model or wildcard (e.g. gemini-*)"
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
                style={{ maxWidth: 320 }}
              />
              <button
                className="btn sm"
                onClick={() => {
                  if (!newModel.trim()) return;
                  policyMutation.mutate({
                    ...latestPolicy.rules,
                    allowedModels: Array.from(
                      new Set([...latestPolicy.rules.allowedModels, newModel.trim()])
                    ),
                  });
                  setNewModel("");
                }}
              >
                Allow Model
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === "audit" && (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <h3 style={{ margin: 0, fontSize: 15 }}>Audit Log</h3>
            <a className="btn secondary sm" href="/v1/audit/export" download="audit.ndjson">
              <Download size={13} /> Export NDJSON
            </a>
          </div>
          <div style={{ display: "grid", gap: 6 }}>
            {(auditQ.data?.logs ?? []).map((log) => (
              <div
                key={log._id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 12,
                  padding: "8px 10px",
                  background: "var(--bg-elevated)",
                  borderRadius: 6,
                }}
              >
                <span>
                  <code>{log.action}</code> · {log.resource}
                </span>
                <span style={{ color: "var(--muted)" }}>
                  <span className="badge" style={{ marginRight: 8 }}>{log.outcome}</span>
                  {new Date(log.at).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
