import { useQuery } from "@tanstack/react-query";
import { Coins, Cpu, Layers, Zap } from "lucide-react";
import { apiFetch } from "../../lib/api.ts";

export function UsagePage() {
  const usageQ = useQuery({
    queryKey: ["usage"],
    queryFn: () =>
      apiFetch<{
        totals: {
          tokensIn: number;
          tokensOut: number;
          tokensCached: number;
          costUsd: number;
          savedCacheHits: number;
          savedContextPruning: number;
          savedRollover: number;
        };
        records: Array<{
          _id: string;
          model: string;
          costUsd: number;
          costSource: string;
          tokens: { in: number; out: number; cached: number };
          savedTokens?: { cacheHits?: number; contextPruning?: number; rolloverSummaries?: number };
          at: string;
        }>;
      }>("/v1/usage"),
  });

  const t = usageQ.data?.totals;
  const totalSaved =
    (t?.savedCacheHits ?? 0) + (t?.savedContextPruning ?? 0) + (t?.savedRollover ?? 0);
  const totalUsed = (t?.tokensIn ?? 0) + (t?.tokensOut ?? 0);
  const pct = (n: number) => (totalSaved > 0 ? Math.round((n / totalSaved) * 100) : 0);

  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div>
        <h1 style={{ margin: 0, fontSize: 22 }}>Usage & Token Savings</h1>
        <div style={{ fontSize: 13, color: "var(--muted)", marginTop: 4 }}>
          Measured token consumption, declared-price cost, and savings by source.
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 14 }}>
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--muted)" }}>
            <span>Input Tokens</span>
            <Cpu size={14} color="#818cf8" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 8 }}>
            {(t?.tokensIn ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--muted)" }}>
            <span>Output Tokens</span>
            <Layers size={14} color="#38bdf8" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 8 }}>
            {(t?.tokensOut ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--muted)" }}>
            <span>Total Cost (USD)</span>
            <Coins size={14} color="var(--warn)" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 8 }}>
            ${(t?.costUsd ?? 0).toFixed(4)}
          </div>
        </div>
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--muted)" }}>
            <span>Tokens Saved</span>
            <Zap size={14} color="var(--success)" />
          </div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 8, color: "#6ee7b7" }}>
            {totalSaved.toLocaleString()}
          </div>
        </div>
      </div>

      <div className="card" style={{ display: "grid", gap: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Tokens Saved Breakdown</h3>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>
            {totalUsed + totalSaved > 0
              ? `${Math.round((totalSaved / (totalUsed + totalSaved)) * 100)}% reduction`
              : "0% reduction"}
          </span>
        </div>

        {[
          { label: "Response Cache Hits", value: t?.savedCacheHits ?? 0 },
          { label: "Context Pruning (Rolling History)", value: t?.savedContextPruning ?? 0 },
          { label: "Rollover Summaries (Continuation Packs)", value: t?.savedRollover ?? 0 },
        ].map((row) => (
          <div key={row.label} style={{ display: "grid", gap: 6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
              <span>{row.label}</span>
              <span style={{ color: "#6ee7b7", fontWeight: 600 }}>
                {row.value.toLocaleString()} ({pct(row.value)}%)
              </span>
            </div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${pct(row.value)}%` }} />
            </div>
          </div>
        ))}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0, fontSize: 15 }}>Recent Prompt Usage</h3>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
            <thead>
              <tr style={{ textAlign: "left", color: "var(--muted)", borderBottom: "1px solid var(--border)" }}>
                <th style={{ padding: "8px 6px" }}>Model</th>
                <th style={{ padding: "8px 6px" }}>In / Out</th>
                <th style={{ padding: "8px 6px" }}>Saved</th>
                <th style={{ padding: "8px 6px" }}>Cost</th>
                <th style={{ padding: "8px 6px" }}>Time</th>
              </tr>
            </thead>
            <tbody>
              {(usageQ.data?.records ?? []).slice(0, 20).map((r) => {
                const s =
                  (r.savedTokens?.cacheHits ?? 0) +
                  (r.savedTokens?.contextPruning ?? 0) +
                  (r.savedTokens?.rolloverSummaries ?? 0);
                return (
                  <tr key={r._id} style={{ borderBottom: "1px solid var(--border)" }}>
                    <td style={{ padding: "8px 6px" }}>
                      <code>{r.model}</code>
                    </td>
                    <td style={{ padding: "8px 6px" }}>
                      {r.tokens.in} / {r.tokens.out}
                    </td>
                    <td style={{ padding: "8px 6px", color: "#6ee7b7" }}>{s}</td>
                    <td style={{ padding: "8px 6px" }}>${(r.costUsd ?? 0).toFixed(5)}</td>
                    <td style={{ padding: "8px 6px", color: "var(--muted)" }}>
                      {new Date(r.at).toLocaleString()}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
