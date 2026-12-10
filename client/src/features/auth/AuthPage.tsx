import { useState, type FormEvent } from "react";
import { apiFetch } from "../../lib/api.ts";

export function AuthPage({ onSuccess }: { onSuccess: () => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [orgName, setOrgName] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      if (mode === "register") {
        await apiFetch("/v1/auth/register", {
          method: "POST",
          body: { email, password, name, ...(orgName ? { orgName } : {}) },
        });
      } else {
        await apiFetch("/v1/auth/login", {
          method: "POST",
          body: { email, password, ...(totpCode ? { totpCode } : {}) },
        });
      }
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    }
  }

  return (
    <div style={{ maxWidth: 420, margin: "64px auto", padding: 16 }}>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>
          {mode === "login" ? "Sign in to InstantDev" : "Create your InstantDev account"}
        </h2>
        {window.location.pathname === "/device" && (
          <div
            style={{
              marginBottom: 12,
              padding: "8px 10px",
              borderRadius: 6,
              background: "#132238",
              fontSize: 13,
            }}
          >
            Sign in or create an account to authorize your laptop CLI.
          </div>
        )}
        <form onSubmit={handleSubmit} style={{ display: "grid", gap: 12 }}>
          {mode === "register" && (
            <>
              <input
                className="input"
                placeholder="Your name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
              <input
                className="input"
                placeholder="Organization name (optional)"
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
              />
            </>
          )}
          <input
            className="input"
            type="email"
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <input
            className="input"
            type="password"
            placeholder="Password (min 10 chars)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          {mode === "login" && (
            <input
              className="input"
              placeholder="2FA TOTP code (if enabled)"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
            />
          )}
          {error && <div style={{ color: "var(--danger)", fontSize: 13 }}>{error}</div>}
          <button className="btn" type="submit">
            {mode === "login" ? "Sign in" : "Sign up"}
          </button>
        </form>
        <div style={{ marginTop: 14, fontSize: 13, color: "var(--muted)" }}>
          {mode === "login" ? (
            <>
              New here?{" "}
              <button className="btn secondary" onClick={() => setMode("register")}>
                Create account
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button className="btn secondary" onClick={() => setMode("login")}>
                Sign in
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
