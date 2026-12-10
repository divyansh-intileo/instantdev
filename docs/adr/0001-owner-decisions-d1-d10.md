# ADR-0001: Owner Decisions D1–D10

- **Status:** Proposed (Recorded from `AIGov CLI — Production-Ready Plan.md`, Section 10)
- **Date:** 2026-12-02

## Context
Before implementing Phase 1 of the AIGov CLI (Local Brain slice), the product owner decisions `D1–D10` from [AIGov CLI — Production-Ready Plan.md](../../AIGov%20CLI%20%E2%80%94%20Production-Ready%20Plan.md) must be explicitly recorded so scope, security boundaries, and registry traceability remain auditable.

## Decisions

| ID | Topic | Decision / Default Baseline | Registry Basis |
| --- | --- | --- | --- |
| **D1** | CLI relationship to InstantDev | CLI requires an InstantDev account and acts as its **Local Brain**; keep a limited offline mode governed by a signed, time-bounded policy bundle. | C-008, N-001, N-002 |
| **D2** | Reopen Anthropic Messages API scope | **Approved to reopen:** implement Anthropic Messages API as a first-class resource adapter in Phase 1 (reopening conditional `F-007`). | F-007 |
| **D3** | Cursor and Antigravity integration | **Deferred to Phase 5:** keep `AgentAdapter` separate from `ModelAdapter` (`F-001`); verify actual integration surfaces before committing. | F-001, F-003 |
| **D4** | Local response cache | **Default OFF:** prohibited until a dedicated freshness ADR (key, TTL, invalidation on policy/model-version change) is approved. | M-010, ADR-075 |
| **D5** | Fallback authority | **Human-only:** routing never implies fallback permission; provider/resource failures pause, preserve state, and ask the user. | E-006, E-007 |
| **D6** | Content logging default | **Default OFF:** audit records store content hashes and classification findings only, never prompt/response text unless policy explicitly enables it. | K-003, H-007 |
| **D7** | Regulatory mapping | Compliance obligations (e.g., DPDP Act 2023, RBI guidance) must be mapped to concrete policy rules with compliance sign-off prior to production rollout. | §16.1 |
| **D8** | Registration & tenant model | Org invite for work use; if self-signup is enabled, isolate each user in a dedicated personal tenant with cross-tenant negative tests. | H-010, N-002 |
| **D9** | Provider terms for user-owned accounts | Use supported credentials only (API keys); never extract or reuse session/subscription tokens from other apps; verify each provider's current terms before launch. | C-008, G-011 |
| **D10** | Central storage & offline bundle validity | Central stores metadata, usage counters, and audit hashes/findings only; offline policy bundles enforce a strict `expires_at` after which cloud connections stop. | D-003, §5.7 |

## Consequences
- `packages/adapters-anthropic` is in scope for Phase 1 (`D2`).
- `packages/adapters-agent` is stubbed/deferred to Phase 5 (`D3`).
- All audit and sync schemas enforce no-prompt-text by default (`D6`, `D10`).
