import { useQuery } from '@tanstack/react-query'
import { Banknote, CheckCircle2, Coins, Database, Gauge, Sparkles, Zap } from 'lucide-react'
import { apiFetch } from '../../lib/api'
import { Card, EmptyState, PageHeader, Progress, SkeletonRows } from '../../components/ui'

type UsageResponse = {
  totals: {
    tokensIn: number
    tokensOut: number
    tokensCached: number
    costUsd: number
    savedCacheHits: number
    savedContextPruning: number
    savedRollover: number
  }
  kpis?: {
    verifiedTasksCount: number
    tasksWithVerifyCount: number
    firstPassVerificationPct: number | null
    costPerVerifiedTaskUsd: number | null
  }
  records: Array<{
    _id: string
    taskId: string
    model: string
    costUsd: number
    costSource: 'measured' | 'estimated' | 'unavailable'
    tokens: { in: number; out: number; cached: number }
    savedTokens?: { cacheHits?: number; contextPruning?: number; rolloverSummaries?: number }
  }>
}

type BudgetsResponse = {
  budgets: Array<{
    teamId: string
    teamName: string
    budget: { tokens: number; usd: number; period: string }
    spentUsd?: number
    spentTokens?: number
  }>
}

export function UsagePage() {
  const usage = useQuery({
    queryKey: ['usage'],
    queryFn: () => apiFetch<UsageResponse>('/v1/usage'),
  })
  const budgetsQ = useQuery({
    queryKey: ['budgets'],
    queryFn: () => apiFetch<BudgetsResponse>('/v1/budgets'),
  })

  const t = usage.data?.totals
  const totalSaved =
    (t?.savedCacheHits ?? 0) + (t?.savedContextPruning ?? 0) + (t?.savedRollover ?? 0)
  const pct = (n: number) => (totalSaved > 0 ? Math.round((n / totalSaved) * 100) : 0)
  const value = (n?: number) => (n == null ? 'Unavailable' : n.toLocaleString())

  return (
    <>
      <PageHeader
        eyebrow="Efficiency"
        title="Usage, cost & savings"
        description="Understand where tokens go—and where the control plane saves them."
      />
      {usage.isPending ? (
        <Card>
          <SkeletonRows count={8} />
        </Card>
      ) : (
        <>
          <div className="usage-kpis">
            <Metric icon={<Database />} label="Input tokens" value={value(t?.tokensIn)} />
            <Metric icon={<Sparkles />} label="Output tokens" value={value(t?.tokensOut)} />
            <Metric icon={<Zap />} label="Cached tokens" value={value(t?.tokensCached)} tone="green" />
            <Metric
              icon={<Banknote />}
              label="Total cost"
              value={t ? `$${t.costUsd.toFixed(4)}` : 'Unavailable'}
            />
            <Metric
              icon={<Coins />}
              label="Tokens saved"
              value={t ? totalSaved.toLocaleString() : 'Unavailable'}
              tone="green"
            />
            <Metric
              icon={<Banknote />}
              label="Cost / verified task"
              value={
                usage.data?.kpis?.costPerVerifiedTaskUsd != null
                  ? `$${usage.data.kpis.costPerVerifiedTaskUsd.toFixed(4)}`
                  : 'Unavailable'
              }
            />
            <Metric
              icon={<CheckCircle2 />}
              label="First-pass verify %"
              value={
                usage.data?.kpis?.firstPassVerificationPct != null
                  ? `${usage.data.kpis.firstPassVerificationPct}%`
                  : 'Unavailable'
              }
              tone="green"
            />
          </div>

          <div className="usage-layout">
            <Card>
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Token efficiency</p>
                  <h2>Tokens saved</h2>
                </div>
                <Coins size={19} />
              </div>
              {usage.isError ? (
                <EmptyState title="Savings telemetry unavailable" />
              ) : (
                <div className="savings-list">
                  <Saving
                    label="Cache hits"
                    tokens={t?.savedCacheHits ?? 0}
                    percent={pct(t?.savedCacheHits ?? 0)}
                  />
                  <Saving
                    label="Context pruning"
                    tokens={t?.savedContextPruning ?? 0}
                    percent={pct(t?.savedContextPruning ?? 0)}
                  />
                  <Saving
                    label="Rollover summaries"
                    tokens={t?.savedRollover ?? 0}
                    percent={pct(t?.savedRollover ?? 0)}
                  />
                </div>
              )}
            </Card>

            <Card>
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Guardrails</p>
                  <h2>Team budgets</h2>
                </div>
                <Gauge size={19} />
              </div>
              {budgetsQ.data?.budgets.length ? (
                <div className="budget-list">
                  {budgetsQ.data.budgets.map((b) => {
                    const spent = b.spentUsd ?? t?.costUsd ?? 0
                    const limit = b.budget?.usd || 100
                    const spentTok = b.spentTokens ?? 0
                    const tokLimit = b.budget?.tokens || 1_000_000
                    return (
                      <div key={b.teamId}>
                        <span>
                          <strong>{b.teamName}</strong>
                          <small>
                            ${spent.toFixed(2)} of ${limit} · {spentTok.toLocaleString()} / {tokLimit.toLocaleString()} tok ({b.budget?.period ?? 'monthly'})
                          </small>
                        </span>
                        <Progress value={Math.min(100, Math.max((spent / limit) * 100, (spentTok / tokLimit) * 100))} />
                      </div>
                    )
                  })}
                </div>
              ) : (
                <EmptyState title="Budget telemetry unavailable" />
              )}
            </Card>
          </div>

          <Card>
            <div className="section-heading">
              <div>
                <h2>Recent prompt usage</h2>
                <p>Measurement quality is shown explicitly for every record.</p>
              </div>
            </div>
            {usage.data?.records.length ? (
              <div className="data-table">
                <div className="table-head">
                  <span>Task</span>
                  <span>Model</span>
                  <span>Tokens</span>
                  <span>Cost</span>
                  <span>Quality</span>
                </div>
                {usage.data.records.map((r) => (
                  <div className="table-row" key={r._id}>
                    <code>{String(r.taskId).slice(-8)}</code>
                    <code>{r.model}</code>
                    <span>{((r.tokens?.in ?? 0) + (r.tokens?.out ?? 0)).toLocaleString()}</span>
                    <span>${(r.costUsd ?? 0).toFixed(5)}</span>
                    <span className={`quality quality--${r.costSource}`}>{r.costSource}</span>
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState
                title="Prompt usage unavailable"
                detail="No measured, estimated, or unavailable records were returned."
              />
            )}
          </Card>
        </>
      )}
    </>
  )
}

function Metric({
  icon,
  label,
  value,
  tone = '',
}: {
  icon: React.ReactNode
  label: string
  value: string
  tone?: string
}) {
  return (
    <Card className="usage-metric">
      <span className={tone}>{icon}</span>
      <small>{label}</small>
      <strong className={value === 'Unavailable' ? 'unavailable-value' : ''}>{value}</strong>
    </Card>
  )
}

function Saving({ label, tokens, percent }: { label: string; tokens: number; percent: number }) {
  return (
    <div>
      <span>
        <strong>{label}</strong>
        <b>
          {tokens.toLocaleString()} ({percent}%)
        </b>
      </span>
      <Progress value={percent} tone="green" />
    </div>
  )
}
