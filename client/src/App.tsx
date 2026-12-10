import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Settings,
  ShieldAlert,
  Sparkles,
  Terminal,
} from "lucide-react";
import { NavLink, Route, Routes } from "react-router-dom";
import { apiFetch } from "./lib/api.ts";
import { AuthPage } from "./features/auth/AuthPage.tsx";
import { DeviceApprovePage } from "./features/auth/DeviceApprovePage.tsx";
import { OnboardingPage } from "./features/onboarding/OnboardingPage.tsx";
import { DashboardPage } from "./features/tasks/DashboardPage.tsx";
import { TaskDetailPage } from "./features/tasks/TaskDetailPage.tsx";
import { ApprovalsPage } from "./features/approvals/ApprovalsPage.tsx";
import { UsagePage } from "./features/usage/UsagePage.tsx";
import { SettingsPage } from "./features/settings/SettingsPage.tsx";

export default function App() {
  const qc = useQueryClient();
  const meQ = useQuery({
    queryKey: ["me"],
    queryFn: () =>
      apiFetch<{
        user: { id: string; email: string; name: string } | null;
        org: { id: string; name: string } | null;
        role: string;
      }>("/v1/auth/me"),
    retry: false,
  });

  const pendingApprovalsQ = useQuery({
    queryKey: ["approvals", "pending-count"],
    queryFn: () =>
      apiFetch<{ approvals: Array<{ id: string }> }>("/v1/approvals?status=pending"),
    enabled: Boolean(meQ.data?.user),
    refetchInterval: 10_000,
  });

  if (meQ.isLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", color: "var(--muted)" }}>
        Loading InstantDev Control Plane...
      </div>
    );
  }

  if (meQ.isError || !meQ.data?.user) {
    return <AuthPage onSuccess={() => void qc.invalidateQueries({ queryKey: ["me"] })} />;
  }

  async function logout() {
    await apiFetch("/v1/auth/logout", { method: "POST" });
    void qc.invalidateQueries({ queryKey: ["me"] });
  }

  const pendingCount = pendingApprovalsQ.data?.approvals.length ?? 0;

  return (
    <div style={{ minHeight: "100vh", display: "grid", gridTemplateColumns: "248px 1fr" }}>
      <aside
        style={{
          borderRight: "1px solid var(--border)",
          background: "var(--bg-elevated)",
          padding: 16,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "4px 6px" }}>
          <div
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              background: "linear-gradient(135deg, #6366f1, #10b981)",
              display: "grid",
              placeItems: "center",
            }}
          >
            <Terminal size={17} color="#fff" />
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15, letterSpacing: "-0.01em" }}>InstantDev</div>
            <div style={{ fontSize: 11, color: "var(--muted)" }}>
              {meQ.data.org?.name} · <span style={{ color: "#a5b4fc" }}>{meQ.data.role}</span>
            </div>
          </div>
        </div>

        <nav style={{ display: "grid", gap: 4 }}>
          <NavLink to="/" end className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <LayoutDashboard size={15} /> Dashboard
            </span>
          </NavLink>
          <NavLink to="/approvals" className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <ShieldAlert size={15} /> Approvals
            </span>
            {pendingCount > 0 && <span className="badge pending">{pendingCount}</span>}
          </NavLink>
          <NavLink to="/usage" className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <BarChart3 size={15} /> Usage & Savings
            </span>
          </NavLink>
          <NavLink to="/settings" className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <Settings size={15} /> Admin & Settings
            </span>
          </NavLink>
          <NavLink to="/device" className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <KeyRound size={15} /> Authorize CLI
            </span>
          </NavLink>
          <NavLink to="/onboarding" className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <Sparkles size={15} /> Setup Wizard
            </span>
          </NavLink>
        </nav>

        <div
          style={{
            marginTop: "auto",
            borderTop: "1px solid var(--border)",
            paddingTop: 12,
            display: "grid",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--muted)" }}>
            <Activity size={13} color="var(--success)" />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{meQ.data.user.email}</span>
          </div>
          <button className="btn secondary" onClick={() => void logout()} style={{ width: "100%" }}>
            <LogOut size={14} /> Sign out
          </button>
        </div>
      </aside>

      <main style={{ padding: "28px 32px", maxWidth: 1200, width: "100%" }}>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/onboarding" element={<OnboardingPage />} />
          <Route path="/tasks/:id" element={<TaskDetailPage />} />
          <Route path="/approvals" element={<ApprovalsPage />} />
          <Route path="/usage" element={<UsagePage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/device" element={<DeviceApprovePage />} />
        </Routes>
      </main>
    </div>
  );
}
