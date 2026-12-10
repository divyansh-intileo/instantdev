import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { apiFetch } from "../../lib/api.ts";

export function DeviceApprovePage() {
  const [params] = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(approve: boolean) {
    setError(null);
    try {
      const res = await apiFetch<{ status: string }>("/v1/auth/device/approve", {
        method: "POST",
        body: { userCode: code.trim().toUpperCase(), approve },
      });
      setStatus(`Device ${res.status}. You can return to your terminal.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to approve device");
    }
  }

  return (
    <div style={{ maxWidth: 460, margin: "48px auto" }} className="card">
      <h2 style={{ marginTop: 0 }}>Authorize CLI Device</h2>
      <p style={{ color: "var(--muted)", fontSize: 14 }}>
        Confirm the code shown in your terminal before approving access.
      </p>
      <input
        className="input"
        placeholder="WDJB-MJHT"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        style={{ fontFamily: "monospace", fontSize: 18, letterSpacing: 2, marginBottom: 14 }}
      />
      {status && <div style={{ color: "var(--success)", marginBottom: 10 }}>{status}</div>}
      {error && <div style={{ color: "var(--danger)", marginBottom: 10 }}>{error}</div>}
      <div style={{ display: "flex", gap: 10 }}>
        <button className="btn" onClick={() => decide(true)}>
          Approve Device
        </button>
        <button className="btn danger" onClick={() => decide(false)}>
          Deny
        </button>
      </div>
    </div>
  );
}
