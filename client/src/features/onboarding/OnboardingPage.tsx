import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { apiFetch } from "../../lib/api.ts";

export function OnboardingPage() {
  const nav = useNavigate();
  const [step, setStep] = useState(1);
  const [inviteEmail, setInviteEmail] = useState("");
  const [teamName, setTeamName] = useState("Core Engineering");
  const [projectName, setProjectName] = useState("main-repo");
  const [repoRemote, setRepoRemote] = useState("org/main-repo");
  const [teamId, setTeamId] = useState("");
  const [budgetUsd, setBudgetUsd] = useState("100");
  const [msg, setMsg] = useState<string | null>(null);

  async function nextStep() {
    setMsg(null);
    if (step === 1 && inviteEmail) {
      const me = await apiFetch<{ org: { id: string } }>("/v1/auth/me");
      await apiFetch(`/v1/orgs/${me.org.id}/invites`, {
        method: "POST",
        body: { email: inviteEmail, role: "developer", teamIds: [] },
      });
    } else if (step === 2) {
      const t = await apiFetch<{ id: string }>("/v1/teams", {
        method: "POST",
        body: { name: teamName, budget: { tokens: 1_000_000, usd: Number(budgetUsd) || 100, period: "monthly" } },
      });
      setTeamId(t.id);
    } else if (step === 3 && teamId) {
      await apiFetch("/v1/projects", {
        method: "POST",
        body: { name: projectName, teamId, repo: { provider: "github", remoteId: repoRemote } },
      });
    } else if (step === 4) {
      nav("/");
      return;
    }
    setStep((s) => s + 1);
  }

  return (
    <div style={{ maxWidth: 560, margin: "32px auto" }} className="card">
      <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 8 }}>
        Onboarding Wizard — Step {step} of 4
      </div>
      {step === 1 && (
        <>
          <h2 style={{ marginTop: 0 }}>1. Invite Teammates</h2>
          <input
            className="input"
            placeholder="teammate@company.com (optional)"
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
          />
        </>
      )}
      {step === 2 && (
        <>
          <h2 style={{ marginTop: 0 }}>2. Create First Team</h2>
          <input
            className="input"
            value={teamName}
            onChange={(e) => setTeamName(e.target.value)}
          />
        </>
      )}
      {step === 3 && (
        <>
          <h2 style={{ marginTop: 0 }}>3. Connect Repository</h2>
          <div style={{ display: "grid", gap: 10 }}>
            <input
              className="input"
              placeholder="Project name"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
            />
            <input
              className="input"
              placeholder="GitHub owner/repo"
              value={repoRemote}
              onChange={(e) => setRepoRemote(e.target.value)}
            />
          </div>
        </>
      )}
      {step === 4 && (
        <>
          <h2 style={{ marginTop: 0 }}>4. Approved Models & Budget</h2>
          <p style={{ color: "var(--muted)", fontSize: 14 }}>
            Claude Sonnet 4, Antigravity Coding 1, and Local LLM are enabled by default.
          </p>
          <input
            className="input"
            type="number"
            value={budgetUsd}
            onChange={(e) => setBudgetUsd(e.target.value)}
          />
        </>
      )}
      {msg && <div style={{ color: "var(--success)", marginTop: 10 }}>{msg}</div>}
      <div style={{ marginTop: 16, display: "flex", justifyContent: "flex-end" }}>
        <button className="btn" onClick={() => void nextStep()}>
          {step === 4 ? "Finish" : "Continue"}
        </button>
      </div>
    </div>
  );
}
