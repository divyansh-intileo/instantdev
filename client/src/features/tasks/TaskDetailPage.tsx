import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'react-router'
import {
  AlertTriangle,
  ArchiveRestore,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  CirclePause,
  CirclePlay,
  FileCode2,
  GitBranch,
  Pause,
  ShieldCheck,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { apiFetch, connectTaskEvents } from '../../lib/api'
import { Card, EmptyState, PageHeader, SkeletonRows, Status, StatusPill } from '../../components/ui'

type TaskEvent = {
  id: string
  seq: number
  type: string
  actor: { kind: string; id: string }
  payload: Record<string, unknown>
  summary?: { text: string; why?: string }
  at: string
}

type WorkPackage = {
  id: string
  title: string
  description?: string
  ownerRole: string
  dependsOn: string[]
  writeScope: string[]
  acceptanceCriteria: string[]
  status: string
}

type TaskPlan = {
  summary: string
  goals: string[]
  acceptanceCriteria: string[]
  openQuestions: string[]
  workPackages: WorkPackage[]
  status: 'draft' | 'approved' | 'rejected'
  approvedBy?: string
  approvedAt?: string
}

type TaskDetailResponse = {
  task: {
    id: string
    projectId: string
    title: string
    status: Status
    spec?: string
    plan?: TaskPlan | null
    branch?: string
    pullRequest?: { url?: string; number?: number; branch?: string; baseBranch?: string } | null
    lastSeq: number
  }
  events: TaskEvent[]
  prompts: Array<{ id: string; seq: number; textMasked: string; modelRef: string; status: string }>
}

type TaskEvidenceResponse = {
  intent: {
    title: string
    spec: string | null
    plan: TaskPlan | null
    plannedWriteScope: string[]
    prompts: Array<{
      id: string
      seq: number
      textMasked: string
      modelRef: string
      status: string
      rolledBackAt: string | null
    }>
  }
  actual: {
    branch: string | null
    baseCommit: string | null
    filesRead: Array<{ seq: number; path: string; at: string }>
    changes: Array<{
      promptId: string
      path: string
      status: string
      add: number
      del: number
      rolledBack: boolean
    }>
    totalAdd: number
    totalDel: number
    commands: Array<{ seq: number; command: string; exitCode?: number; at: string }>
  }
  policy: {
    version: number
    allowedModels: string[]
    allowedTools: string[]
    writePathAllowlist: string[]
    writePathDenylist: string[]
    requireApprovalFor: string[]
    maxTokensPerPrompt: number
    maxCostUsdPerTask: number
    taskRoutingRules: Array<{ taskType: string; model: string; allowLimitFallback?: boolean }>
  }
  verifications: Array<{
    seq: number
    passed: boolean
    attempt?: number
    maxAttempts?: number
    command?: string
    exitCode?: number
    summary: string
    output?: string
    at: string
  }>
  approvals: Array<{
    id: string
    action: string
    risk: string
    scope: string
    status: string
    decidedBy: string | null
    decidedVia: string | null
    reason: string | null
    createdAt: string
    updatedAt: string
  }>
  routingDecisions: TaskEvent[]
}

const tabs = ['Live timeline', 'Changes by prompt', 'Plan & work packages', 'Trust & evidence']

export function TaskDetailPage() {
  const { id = '' } = useParams()
  const qc = useQueryClient()
  const [tab, setTab] = useState(0)
  const [liveEvents, setLiveEvents] = useState<TaskEvent[]>([])
  const [selectedEvent, setSelectedEvent] = useState<TaskEvent | null>(null)
  const [rollbackPromptId, setRollbackPromptId] = useState<string | null>(null)
  const [rollbackConfirm, setRollbackConfirm] = useState('')
  const [rollbackError, setRollbackError] = useState('')
  const [rollbackConflict, setRollbackConflict] = useState(false)
  const [fallbackModel, setFallbackModel] = useState('')
  const [prMessage, setPrMessage] = useState('')

  const modelsQ = useQuery({
    queryKey: ['models'],
    queryFn: () =>
      apiFetch<{ models: Array<{ model: string; provider: string }> }>('/v1/models'),
  })

  const taskQ = useQuery({
    queryKey: ['task', id],
    queryFn: () => apiFetch<TaskDetailResponse>(`/v1/tasks/${id}`),
    enabled: Boolean(id),
  })

  const changesQ = useQuery({
    queryKey: ['task-changes', id],
    queryFn: () =>
      apiFetch<{
        byPrompt: Array<{
          promptId: string
          seq: number
          textMasked: string
          rolledBackAt: string | null
          files: Array<{
            path: string
            status: string
            add: number
            del: number
            diffRef?: string | null
          }>
        }>
      }>(`/v1/tasks/${id}/changes?groupBy=prompt`),
    enabled: Boolean(id),
  })

  const usageQ = useQuery({
    queryKey: ['task-usage', id],
    queryFn: () =>
      apiFetch<{ costUsd: number; tokensIn: number; tokensOut: number; savedTokens: number }>(
        `/v1/usage/tasks/${id}`,
      ),
    enabled: Boolean(id),
  })

  const evidenceQ = useQuery({
    queryKey: ['task-evidence', id],
    queryFn: () => apiFetch<TaskEvidenceResponse>(`/v1/tasks/${id}/evidence`),
    enabled: Boolean(id),
  })

  useEffect(() => {
    if (taskQ.data?.events) {
      setLiveEvents(taskQ.data.events)
    }
  }, [taskQ.data?.events])

  useEffect(() => {
    if (!id) return
    const lastSeq = taskQ.data?.task.lastSeq ?? 0
    const socket = connectTaskEvents(id, lastSeq, (msg) => {
      const frame = msg as { op?: string; event?: TaskEvent }
      if (frame.op === 'event' && frame.event) {
        const incoming = frame.event
        setLiveEvents((prev) =>
          prev.some((e) => e.seq === incoming.seq) ? prev : [...prev, incoming],
        )
      }
    })
    return () => socket.close()
  }, [id, taskQ.data?.task.lastSeq])

  const cmdMutation = useMutation({
    mutationFn: (type: 'pause' | 'resume' | 'cancel') =>
      apiFetch(`/v1/tasks/${id}/commands`, {
        method: 'POST',
        body: JSON.stringify({ type, payload: {} }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['task', id] }),
  })

  const rollbackMutation = useMutation({
    mutationFn: ({ promptId, force }: { promptId: string; force?: boolean }) =>
      apiFetch(`/v1/tasks/${id}/prompts/${promptId}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ force: Boolean(force) }),
      }),
    onSuccess: () => {
      setRollbackPromptId(null)
      setRollbackConfirm('')
      setRollbackError('')
      setRollbackConflict(false)
      void qc.invalidateQueries({ queryKey: ['task-changes', id] })
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : 'Rollback failed'
      setRollbackError(msg)
      if (msg.toLowerCase().includes('later prompts modified')) {
        setRollbackConflict(true)
      }
    },
  })

  const planMutation = useMutation({
    mutationFn: (decision: 'approved' | 'rejected') =>
      apiFetch(`/v1/tasks/${id}/plan/approve`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['task', id] }),
  })

  const fallbackMutation = useMutation({
    mutationFn: (toModel: string) =>
      apiFetch('/v1/models/switch-authorise', {
        method: 'POST',
        body: JSON.stringify({
          taskId: id,
          fromModel: taskQ.data?.prompts.at(-1)?.modelRef ?? 'current',
          toModel,
          reason: 'Human-authorised fallback via Web UI',
        }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['task', id] }),
  })

  const prMutation = useMutation({
    mutationFn: () =>
      apiFetch<{
        approvalRequired?: boolean
        message?: string
        pullRequest?: { url?: string; number?: number }
        preview?: { title: string; evidenceUrl: string }
      }>(`/v1/tasks/${id}/pr`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: (res) => {
      if (res.approvalRequired) {
        setPrMessage(res.message ?? 'git_push approval queued in Approvals.')
        void qc.invalidateQueries({ queryKey: ['approvals'] })
      } else if (res.pullRequest?.url) {
        setPrMessage(`Pull Request #${res.pullRequest.number ?? ''} opened.`)
        void qc.invalidateQueries({ queryKey: ['task', id] })
      }
    },
    onError: (err) => {
      setPrMessage(err instanceof Error ? err.message : 'Unable to create PR')
    },
  })

  const task = taskQ.data?.task
  const tokensUsed = (usageQ.data?.tokensIn ?? 0) + (usageQ.data?.tokensOut ?? 0)

  return (
    <>
      <a className="back-link" href="/">
        <ArrowLeft size={14} /> All tasks
      </a>
      <PageHeader
        eyebrow={task?.id ?? id}
        title={task?.title ?? (taskQ.isPending ? 'Loading task…' : 'Task unavailable')}
        actions={
          <div className="task-actions">
            <button className="secondary" onClick={() => cmdMutation.mutate('pause')}>
              <Pause size={14} /> Pause
            </button>
            <button className="secondary" onClick={() => cmdMutation.mutate('resume')}>
              <CirclePlay size={14} /> Resume
            </button>
            <button className="danger" onClick={() => cmdMutation.mutate('cancel')}>
              <Square size={13} /> Cancel
            </button>
            {task?.pullRequest?.url ? (
              <a
                className="primary"
                href={task.pullRequest.url}
                target="_blank"
                rel="noreferrer"
              >
                <GitBranch size={14} /> PR #{task.pullRequest.number ?? 'open'}
              </a>
            ) : (
              task?.branch && (
                <button
                  className="primary"
                  disabled={prMutation.isPending}
                  onClick={() => prMutation.mutate()}
                >
                  <GitBranch size={14} /> {prMutation.isPending ? 'Creating PR…' : 'Create PR'}
                </button>
              )
            )}
          </div>
        }
      />
      {prMessage && <p className="muted-copy" style={{ marginBottom: 12 }}>{prMessage}</p>}
      <div className="task-meta">
        <StatusPill status={task?.status ?? 'paused_offline'} />
        <span>
          Cost <strong>{usageQ.data ? `$${usageQ.data.costUsd.toFixed(4)}` : 'Unavailable'}</strong>
        </span>
        <span>
          Tokens used <strong>{usageQ.data ? tokensUsed.toLocaleString() : 'Unavailable'}</strong>
        </span>
        <span>
          Saved{' '}
          <strong>
            {usageQ.data ? usageQ.data.savedTokens.toLocaleString() : 'Unavailable'}
          </strong>
        </span>
      </div>

      {(task?.status === 'blocked_model_limit' || (!task && taskQ.isError)) && (
        <div className="recovery-banner">
          <AlertTriangle size={19} />
          <div style={{ flex: 1 }}>
            <strong>{task ? 'Model limit reached' : 'Task continuity unavailable'}</strong>
            <p>
              {task
                ? 'The active model hit its provider limit. Authorize a policy-approved fallback to continue.'
                : 'The task service is unreachable; live state and recovery actions cannot be confirmed.'}
            </p>
          </div>
          {task && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <select
                value={fallbackModel || modelsQ.data?.models[0]?.model || ''}
                onChange={(e) => setFallbackModel(e.target.value)}
              >
                {(modelsQ.data?.models ?? []).map((m) => (
                  <option key={m.model} value={m.model}>
                    {m.model}
                  </option>
                ))}
              </select>
              <button
                className="primary"
                disabled={fallbackMutation.isPending}
                onClick={() =>
                  fallbackMutation.mutate(fallbackModel || modelsQ.data?.models[0]?.model || 'gemini-2.5-flash')
                }
              >
                Authorise fallback
              </button>
            </div>
          )}
        </div>
      )}

      {task?.status === 'paused_offline' && (
        <div className="recovery-banner">
          <CirclePause size={19} />
          <div>
            <strong>Runner is offline</strong>
            <p>
              This task is safely paused. It will replay from the last confirmed sequence when the
              device reconnects.
            </p>
          </div>
        </div>
      )}

      <div className="detail-tabs" role="tablist">
        {tabs.map((label, index) => (
          <button
            role="tab"
            aria-selected={tab === index}
            onClick={() => setTab(index)}
            className={tab === index ? 'active' : ''}
            key={label}
          >
            {label}
          </button>
        ))}
      </div>

      {taskQ.isPending ? (
        <Card>
          <SkeletonRows count={6} />
        </Card>
      ) : (
        <div className="detail-content">
          {tab === 0 && (
            <Timeline
              events={liveEvents}
              error={taskQ.isError}
              onWhy={(ev) => setSelectedEvent(ev)}
            />
          )}
          {tab === 1 && (
            <Changes
              byPrompt={changesQ.data?.byPrompt ?? []}
              onRollback={(pid) => setRollbackPromptId(pid)}
            />
          )}
          {tab === 2 && (
            <Plan
              spec={task?.spec}
              plan={task?.plan ?? null}
              onDecide={(decision) => planMutation.mutate(decision)}
              deciding={planMutation.isPending}
            />
          )}
          {tab === 3 && (
            <Trust
              evidence={evidenceQ.data}
              loading={evidenceQ.isPending}
              events={liveEvents}
              onInspectRouting={(ev) => setSelectedEvent(ev)}
            />
          )}
        </div>
      )}

      {selectedEvent && (
        <div className="side-drawer">
          <header>
            <div>
              <p className="eyebrow">Routing & event rationale</p>
              <h2>{selectedEvent.summary?.text ?? selectedEvent.type}</h2>
            </div>
            <button onClick={() => setSelectedEvent(null)}>
              <X size={18} />
            </button>
          </header>
          <div className="drawer-body">
            <h3>Why this action?</h3>
            <p>{selectedEvent.summary?.why ?? 'Recorded from task execution stream.'}</p>
            <h3 style={{ marginTop: 16 }}>Event payload</h3>
            <pre>{JSON.stringify(selectedEvent.payload, null, 2)}</pre>
          </div>
        </div>
      )}

      {rollbackPromptId && (
        <div className="modal-backdrop">
          <div className="confirm-modal">
            <span className="warning-icon">
              <ArchiveRestore size={21} />
            </span>
            <h2>Rollback this prompt?</h2>
            <p>
              This marks the prompt rolled back and prepares an inverse patch on the task branch.
            </p>
            <label>
              Type <code>ROLLBACK</code> to confirm
              <input
                placeholder="ROLLBACK"
                value={rollbackConfirm}
                onChange={(e) => setRollbackConfirm(e.target.value)}
              />
            </label>
            {rollbackError && <p className="form-error">{rollbackError}</p>}
            <div className="button-row">
              <button
                className="secondary"
                onClick={() => {
                  setRollbackPromptId(null)
                  setRollbackError('')
                  setRollbackConflict(false)
                }}
              >
                Cancel
              </button>
              {rollbackConflict ? (
                <button
                  className="danger"
                  disabled={rollbackMutation.isPending}
                  onClick={() =>
                    rollbackMutation.mutate({ promptId: rollbackPromptId, force: true })
                  }
                >
                  Force rollback anyway
                </button>
              ) : (
                <button
                  className="danger"
                  disabled={rollbackConfirm !== 'ROLLBACK' || rollbackMutation.isPending}
                  onClick={() => rollbackMutation.mutate({ promptId: rollbackPromptId })}
                >
                  Create rollback
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function Timeline({
  events,
  error,
  onWhy,
}: {
  events: TaskEvent[]
  error: boolean
  onWhy: (ev: TaskEvent) => void
}) {
  return (
    <Card>
      <div className="section-heading">
        <div>
          <h2>Live timeline</h2>
          <p>Replaying from the last confirmed sequence</p>
        </div>
        <span className="live-label">
          <i /> Live ({events.length})
        </span>
      </div>
      {events.length ? (
        <div className="timeline">
          {events.map((event) => (
            <div className="timeline-event" key={event.seq}>
              <span>
                <Terminal size={15} />
              </span>
              <div>
                <strong>
                  #{event.seq} · {event.summary?.text ?? event.type}
                </strong>
                <p>
                  {event.summary?.why ?? `${event.actor.kind}:${event.actor.id}`} ·{' '}
                  {new Date(event.at).toLocaleTimeString()}
                </p>
                <button onClick={() => onWhy(event)}>
                  Why? <ChevronRight size={13} />
                </button>
                <details>
                  <summary>Raw JSON</summary>
                  <pre>{JSON.stringify(event.payload, null, 2)}</pre>
                </details>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title={error ? 'Timeline unavailable' : 'Waiting for live events'}
          detail={
            error
              ? 'Task metadata could not be loaded.'
              : 'No events have been received for this task yet.'
          }
        />
      )}
    </Card>
  )
}

function Changes({
  byPrompt,
  onRollback,
}: {
  byPrompt: Array<{
    promptId: string
    seq: number
    textMasked: string
    rolledBackAt: string | null
    files: Array<{
      path: string
      status: string
      add: number
      del: number
      diffRef?: string | null
    }>
  }>
  onRollback: (promptId: string) => void
}) {
  const [openDiff, setOpenDiff] = useState<string | null>(null)

  return (
    <Card>
      <div className="section-heading">
        <div>
          <h2>Changes by prompt</h2>
          <p>Every edit grouped by the instruction that produced it</p>
        </div>
      </div>
      {byPrompt.length === 0 ? (
        <EmptyState
          title="No change evidence available"
          detail="File changes will appear here when prompts modify files in the repository."
        />
      ) : (
        <div className="approval-list">
          {byPrompt.map((p) => (
            <article key={p.promptId} style={{ display: 'grid', gap: 10 }}>
              <div className="approval-main">
                <span className="risk-icon">
                  <FileCode2 size={18} />
                </span>
                <div style={{ width: '100%' }}>
                  <span className="badge">Prompt #{p.seq}</span>{' '}
                  {p.rolledBackAt && <span className="badge">Rolled back</span>}
                  <h3>{p.textMasked}</h3>
                  {p.files.length === 0 ? (
                    <p>No files modified in this prompt.</p>
                  ) : (
                    <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                      {p.files.map((f) => {
                        const key = `${p.promptId}:${f.path}`
                        const expanded = openDiff === key
                        return (
                          <div
                            key={f.path}
                            style={{
                              border: '1px solid var(--border, #232f45)',
                              borderRadius: 8,
                              padding: '8px 10px',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: 8,
                              }}
                            >
                              <span>
                                <code>{f.path}</code>{' '}
                                <small className="muted">({f.status})</small>{' '}
                                <span style={{ color: '#22c55e' }}>+{f.add}</span>{' '}
                                <span style={{ color: '#ef4444' }}>-{f.del}</span>
                              </span>
                              <button
                                className="secondary"
                                type="button"
                                onClick={() => setOpenDiff(expanded ? null : key)}
                              >
                                {expanded ? 'Hide diff' : 'View diff'}
                              </button>
                            </div>
                            {expanded && (
                              <div style={{ marginTop: 8 }}>
                                {f.diffRef ? (
                                  <pre
                                    style={{
                                      margin: 0,
                                      padding: 10,
                                      borderRadius: 6,
                                      overflowX: 'auto',
                                      fontSize: 12,
                                      lineHeight: 1.45,
                                      background: 'rgba(0,0,0,0.28)',
                                    }}
                                  >
                                    {f.diffRef.split('\n').map((line, idx) => {
                                      const color =
                                        line.startsWith('+') && !line.startsWith('+++')
                                          ? '#6ee7b7'
                                          : line.startsWith('-') && !line.startsWith('---')
                                            ? '#fca5a5'
                                            : line.startsWith('@@')
                                              ? '#93c5fd'
                                              : 'inherit'
                                      return (
                                        <div key={idx} style={{ color }}>
                                          {line}
                                        </div>
                                      )
                                    })}
                                  </pre>
                                ) : (
                                  <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                                    Diff patch unavailable for this change.
                                  </p>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
              {!p.rolledBackAt && (
                <div className="approval-actions">
                  <button className="secondary" onClick={() => onRollback(p.promptId)}>
                    <ArchiveRestore size={14} /> Rollback prompt
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </Card>
  )
}

function Plan({
  spec,
  plan,
  onDecide,
  deciding,
}: {
  spec?: string
  plan: TaskPlan | null
  onDecide: (decision: 'approved' | 'rejected') => void
  deciding: boolean
}) {
  return (
    <div className="two-column">
      <Card>
        <div className="section-heading">
          <div>
            <p className="eyebrow">Task specification</p>
            <h2>
              Plan & acceptance{' '}
              {plan && <span className="badge">{plan.status}</span>}
            </h2>
          </div>
          {plan?.status === 'draft' && (
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="secondary"
                disabled={deciding}
                onClick={() => onDecide('rejected')}
              >
                Reject
              </button>
              <button
                className="primary"
                disabled={deciding}
                onClick={() => onDecide('approved')}
              >
                Approve plan
              </button>
            </div>
          )}
        </div>

        {plan?.summary || spec ? (
          <p>{plan?.summary ?? spec}</p>
        ) : (
          <EmptyState title="Specification unavailable" />
        )}

        {Boolean(plan?.goals?.length) && (
          <>
            <h3 className="subheading">Goals</h3>
            <ul className="check-list">
              {plan!.goals.map((g) => (
                <li key={g}>{g}</li>
              ))}
            </ul>
          </>
        )}

        <h3 className="subheading">Acceptance criteria</h3>
        {plan?.acceptanceCriteria?.length ? (
          <ul className="check-list">
            {plan.acceptanceCriteria.map((item) => (
              <li key={item}>
                <CheckCircle2 size={15} /> {item}
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="No acceptance criteria" />
        )}

        {Boolean(plan?.openQuestions?.length) && (
          <>
            <h3 className="subheading">Open questions</h3>
            <ul>
              {plan!.openQuestions.map((q) => (
                <li key={q}>{q}</li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <Card>
        <h2>Work packages ({plan?.workPackages?.length ?? 0})</h2>
        {plan?.workPackages?.length ? (
          <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
            {plan.workPackages.map((wp) => (
              <div
                key={wp.id}
                style={{
                  border: '1px solid var(--border, #232f45)',
                  borderRadius: 8,
                  padding: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>
                    <code>{wp.id}</code> · {wp.title}
                  </strong>
                  <span className="badge">{wp.ownerRole}</span>
                </div>
                {wp.description && (
                  <p className="muted" style={{ margin: '6px 0', fontSize: 13 }}>
                    {wp.description}
                  </p>
                )}
                {wp.dependsOn.length > 0 && (
                  <div style={{ fontSize: 12, marginTop: 4 }}>
                    <GitBranch size={12} /> Depends on: <code>{wp.dependsOn.join(', ')}</code>
                  </div>
                )}
                {wp.writeScope.length > 0 && (
                  <div style={{ fontSize: 12, marginTop: 4 }}>
                    Scope: <code>{wp.writeScope.join(', ')}</code>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            title="Work packages pending"
            detail="Run '/plan <request>' in the CLI to generate structured work packages."
          />
        )}
      </Card>
    </div>
  )
}

function Trust({
  evidence,
  loading,
  events,
  onInspectRouting,
}: {
  evidence?: TaskEvidenceResponse
  loading: boolean
  events: TaskEvent[]
  onInspectRouting: (event: TaskEvent) => void
}) {
  if (loading && !evidence) {
    return (
      <Card>
        <SkeletonRows count={5} />
      </Card>
    )
  }

  const filesRead = evidence?.actual.filesRead ?? events.filter((e) => e.type === 'file.read').map((e) => ({
    seq: e.seq,
    path: String(e.payload.path ?? ''),
    at: e.at,
  }))
  const changes = evidence?.actual.changes ?? []
  const verifications = evidence?.verifications ?? []
  const approvals = evidence?.approvals ?? []
  const routingDecisions =
    evidence?.routingDecisions ??
    events.filter((e) => ['model.selected', 'model.switched', 'model.fallback'].includes(e.type))
  const policy = evidence?.policy
  const plannedScope = evidence?.intent.plannedWriteScope ?? []

  return (
    <div className="trust-stack">
      <div className="trust-grid">
        <Card>
          <div className="section-heading">
            <div>
              <p className="eyebrow">Intent vs. actual</p>
              <h2>Scope & file evidence</h2>
            </div>
            <FileCode2 size={18} />
          </div>
          <div className="evidence-body">
            <div className="evidence-block">
              <span className="evidence-label">Intended goal</span>
              <p>{evidence?.intent.plan?.summary ?? evidence?.intent.spec ?? evidence?.intent.title ?? 'Direct prompt execution'}</p>
              {plannedScope.length > 0 && (
                <div className="evidence-tags">
                  {plannedScope.map((scope) => (
                    <code key={scope} className="evidence-pill">{scope}</code>
                  ))}
                </div>
              )}
            </div>

            <div className="evidence-block">
              <span className="evidence-label">
                Actual changes ({changes.length} files · +{evidence?.actual.totalAdd ?? 0} / -{evidence?.actual.totalDel ?? 0})
              </span>
              {changes.length === 0 ? (
                <p className="muted-copy">No file modifications recorded yet.</p>
              ) : (
                <ul className="evidence-list">
                  {changes.map((c, idx) => (
                    <li key={`${c.promptId}-${c.path}-${idx}`}>
                      <code>{c.path}</code>
                      <span>
                        +{c.add} / -{c.del}
                        {c.rolledBack && <em className="evidence-tag-warn">rolled back</em>}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="evidence-block">
              <span className="evidence-label">Files read ({filesRead.length})</span>
              {filesRead.length === 0 ? (
                <p className="muted-copy">No file reads recorded.</p>
              ) : (
                <div className="evidence-tags">
                  {filesRead.slice(0, 12).map((f) => (
                    <code key={`${f.seq}-${f.path}`} className="evidence-pill">{f.path}</code>
                  ))}
                  {filesRead.length > 12 && (
                    <span className="muted-copy">+{filesRead.length - 12} more</span>
                  )}
                </div>
              )}
            </div>
          </div>
        </Card>

        <Card>
          <div className="section-heading">
            <div>
              <p className="eyebrow">Active permissions</p>
              <h2>Policy v{policy?.version ?? 1} guardrails</h2>
            </div>
            <ShieldCheck size={18} />
          </div>
          {!policy ? (
            <EmptyState title="Policy details unavailable" />
          ) : (
            <div className="evidence-body">
              <div className="evidence-block">
                <span className="evidence-label">Write allowlist</span>
                <div className="evidence-tags">
                  {policy.writePathAllowlist.map((p) => (
                    <code key={p} className="evidence-pill">{p}</code>
                  ))}
                </div>
              </div>
              <div className="evidence-block">
                <span className="evidence-label">Write denylist</span>
                <div className="evidence-tags">
                  {policy.writePathDenylist.map((p) => (
                    <code key={p} className="evidence-pill evidence-pill--warn">{p}</code>
                  ))}
                </div>
              </div>
              <div className="evidence-block">
                <span className="evidence-label">Human approval gates</span>
                <div className="evidence-tags">
                  {policy.requireApprovalFor.map((a) => (
                    <span key={a} className="evidence-pill">{a}</span>
                  ))}
                </div>
              </div>
              <div className="evidence-block">
                <span className="evidence-label">Allowed models & limits</span>
                <p className="muted-copy">
                  Max {policy.maxTokensPerPrompt.toLocaleString()} tokens/prompt · ${policy.maxCostUsdPerTask} cap/task ·{' '}
                  {policy.allowedModels.length} allowed model patterns
                </p>
              </div>
            </div>
          )}
        </Card>

        <Card>
          <div className="section-heading">
            <div>
              <p className="eyebrow">Verification</p>
              <h2>Verification logs</h2>
            </div>
            <CheckCircle2 size={18} />
          </div>
          {verifications.length === 0 ? (
            <EmptyState title="No verification events yet" />
          ) : (
            <div className="evidence-body">
              {verifications.map((v) => (
                <div key={v.seq} className="evidence-item">
                  <div className="evidence-item-head">
                    <span className={v.passed ? 'evidence-badge evidence-badge--ok' : 'evidence-badge evidence-badge--fail'}>
                      {v.passed ? 'Passed' : 'Failed'}
                    </span>
                    <strong>{v.summary}</strong>
                    {typeof v.attempt === 'number' && (
                      <small>Attempt {v.attempt}{v.maxAttempts ? `/${v.maxAttempts}` : ''}</small>
                    )}
                  </div>
                  {v.command && (
                    <p className="muted-copy">
                      <code>{v.command}</code>
                      {typeof v.exitCode === 'number' ? ` (exit ${v.exitCode})` : ''}
                    </p>
                  )}
                  {v.output && (
                    <details className="evidence-details">
                      <summary>View output</summary>
                      <pre className="evidence-log">{v.output}</pre>
                    </details>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <div className="section-heading">
            <div>
              <p className="eyebrow">Human oversight</p>
              <h2>Approvals & plan sign-off</h2>
            </div>
            <AlertTriangle size={18} />
          </div>
          <div className="evidence-body">
            {evidence?.intent.plan && (
              <div className="evidence-item">
                <div className="evidence-item-head">
                  <span className={`evidence-badge ${evidence.intent.plan.status === 'approved' ? 'evidence-badge--ok' : ''}`}>
                    Plan {evidence.intent.plan.status}
                  </span>
                  <strong>Execution plan</strong>
                </div>
                {evidence.intent.plan.approvedAt && (
                  <p className="muted-copy">
                    Approved at {new Date(evidence.intent.plan.approvedAt).toLocaleString()}
                  </p>
                )}
              </div>
            )}
            {approvals.length === 0 && !evidence?.intent.plan ? (
              <EmptyState title="No approvals requested" detail="Sensitive actions and plans will appear here." />
            ) : approvals.length === 0 ? (
              <p className="muted-copy">No risky action approvals triggered for this task.</p>
            ) : (
              approvals.map((a) => (
                <div key={a.id} className="evidence-item">
                  <div className="evidence-item-head">
                    <span className={`evidence-badge ${a.status === 'approved' ? 'evidence-badge--ok' : a.status === 'rejected' ? 'evidence-badge--fail' : ''}`}>
                      {a.status}
                    </span>
                    <strong>{a.action}</strong>
                    <small>{a.risk} risk</small>
                  </div>
                  {a.scope && <p className="muted-copy">Scope: <code>{a.scope}</code></p>}
                  {a.reason && <p className="muted-copy">Note: {a.reason}</p>}
                  <small className="muted-copy">
                    {a.decidedVia ? `via ${a.decidedVia} · ` : ''}
                    {new Date(a.createdAt).toLocaleString()}
                  </small>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>

      <Card>
        <div className="section-heading">
          <div>
            <p className="eyebrow">Model routing</p>
            <h2>Routing &quot;Why&quot; decisions</h2>
          </div>
          <GitBranch size={18} />
        </div>
        {routingDecisions.length === 0 ? (
          <EmptyState
            title="No routing switches recorded"
            detail="Model selections, policy task-type routing, and fallback decisions appear here."
          />
        ) : (
          <div className="evidence-body">
            {routingDecisions.map((ev) => (
              <div key={ev.seq} className="evidence-routing-row">
                <div>
                  <strong>{ev.summary?.text ?? ev.type}</strong>
                  <p className="muted-copy">{ev.summary?.why ?? 'Click Why? to inspect full routing payload.'}</p>
                </div>
                <button className="secondary" type="button" onClick={() => onInspectRouting(ev)}>
                  Why? <ChevronRight size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
