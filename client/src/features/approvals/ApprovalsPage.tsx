import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Clock, Database, GraduationCap, Plus, RefreshCw, Search, ShieldAlert, X } from 'lucide-react'
import { Link } from 'react-router'
import { apiFetch } from '../../lib/api'
import { Card, EmptyState, PageHeader, SkeletonRows } from '../../components/ui'

type Approval = {
  id: string
  action: string
  taskId: string
  risk: string
  status: string
  decidedVia?: string
  createdAt?: string
}

type MemoryItem = {
  id: string
  scope: 'org' | 'project'
  projectId: string | null
  kind: 'convention' | 'architecture' | 'gotcha' | 'runbook'
  title: string
  content: string
  tags: string[]
  status: 'pending' | 'approved' | 'rejected' | 'stale'
  retrievalMode: 'lexical'
  provenance: {
    taskId: string | null
    promptId: string | null
    sourcePath: string | null
    proposedBy: string | null
    note: string | null
  }
  decisionReason: string | null
  expiresAt: string
  isStale: boolean
  approvedAt: string | null
  createdAt: string
}

export function ApprovalsPage() {
  const qc = useQueryClient()
  const [section, setSection] = useState<'approvals' | 'learning'>('approvals')
  const [filter, setFilter] = useState('pending')
  const [reasons, setReasons] = useState<Record<string, string>>({})
  const [actionError, setActionError] = useState('')
  const [memoryFilter, setMemoryFilter] = useState('pending')
  const [memoryQuery, setMemoryQuery] = useState('')
  const [memoryEdits, setMemoryEdits] = useState<Record<string, string>>({})
  const [memoryReasons, setMemoryReasons] = useState<Record<string, string>>({})
  const [showPropose, setShowPropose] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newContent, setNewContent] = useState('')
  const [newKind, setNewKind] = useState<'convention' | 'architecture' | 'gotcha' | 'runbook'>('convention')
  const [newTags, setNewTags] = useState('')
  const [newSourcePath, setNewSourcePath] = useState('')

  const approvals = useQuery({
    queryKey: ['approvals'],
    queryFn: () => apiFetch<{ approvals: Approval[] }>('/v1/approvals'),
    refetchInterval: 5000,
  })

  const memoryQ = useQuery({
    queryKey: ['memory', memoryFilter, memoryQuery],
    queryFn: () => {
      const params = new URLSearchParams({ status: memoryFilter })
      if (memoryQuery.trim()) params.set('q', memoryQuery.trim())
      return apiFetch<{
        semanticEnabled: boolean
        retrievalMode: string
        items: MemoryItem[]
      }>(`/v1/memory?${params.toString()}`)
    },
  })

  const memoryPendingQ = useQuery({
    queryKey: ['memory', 'pending-count'],
    queryFn: () => apiFetch<{ items: MemoryItem[] }>('/v1/memory?status=pending'),
  })

  const decideMemory = useMutation({
    mutationFn: ({
      id,
      decision,
      reason,
      editedContent,
    }: {
      id: string
      decision: 'approve' | 'reject'
      reason?: string
      editedContent?: string
    }) =>
      apiFetch(`/v1/memory/${id}/decide`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          ...(reason ? { reason } : {}),
          ...(editedContent ? { editedContent } : {}),
        }),
      }),
    onSuccess: () => {
      setActionError('')
      void qc.invalidateQueries({ queryKey: ['memory'] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Failed to decide memory proposal')
    },
  })

  const staleMemory = useMutation({
    mutationFn: ({ id, refresh }: { id: string; refresh: boolean }) =>
      apiFetch(`/v1/memory/${id}/stale`, {
        method: 'POST',
        body: JSON.stringify({ refresh }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['memory'] })
    },
  })

  const proposeMemory = useMutation({
    mutationFn: () =>
      apiFetch('/v1/memory/proposals', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'org',
          kind: newKind,
          title: newTitle.trim(),
          content: newContent.trim(),
          tags: newTags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
          ...(newSourcePath.trim()
            ? { provenance: { sourcePath: newSourcePath.trim() } }
            : {}),
        }),
      }),
    onSuccess: () => {
      setNewTitle('')
      setNewContent('')
      setNewTags('')
      setNewSourcePath('')
      setShowPropose(false)
      setMemoryFilter('pending')
      void qc.invalidateQueries({ queryKey: ['memory'] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Failed to create memory proposal')
    },
  })

  const decide = useMutation({
    mutationFn: ({
      id,
      decision,
      reason,
    }: {
      id: string
      decision: 'approved' | 'rejected'
      reason?: string
    }) =>
      apiFetch(`/v1/approvals/${id}/decide`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          decidedVia: 'web',
          ...(reason ? { reason } : {}),
        }),
      }),
    onSuccess: () => {
      setActionError('')
      void qc.invalidateQueries({ queryKey: ['approvals'] })
      void qc.invalidateQueries({ queryKey: ['approvals', 'pending-count'] })
      void qc.invalidateQueries({ queryKey: ['tasks'] })
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : 'Failed to record decision')
    },
  })

  const allApprovals = approvals.data?.approvals ?? []
  const pendingCount = allApprovals.filter((a) => a.status === 'pending').length
  const pendingMemoryCount = memoryPendingQ.data?.items.length ?? 0
  const items = allApprovals.filter((item) => filter === 'all' || item.status === filter)

  return (
    <>
      <PageHeader
        eyebrow="Human oversight"
        title="Approvals queue"
        description="Review sensitive actions before an agent can continue."
      />
      <div className="section-tabs">
        <button
          className={section === 'approvals' ? 'active' : ''}
          onClick={() => setSection('approvals')}
        >
          <ShieldAlert size={15} /> Action approvals {pendingCount > 0 && <span>{pendingCount}</span>}
        </button>
        <button
          className={section === 'learning' ? 'active' : ''}
          onClick={() => setSection('learning')}
        >
          <GraduationCap size={16} /> Learning proposals{' '}
          {pendingMemoryCount > 0 && <span>{pendingMemoryCount}</span>}
        </button>
      </div>

      {section === 'learning' ? (
        <Card className="approval-card">
          <div className="section-heading">
            <div>
              <h2>Memory inspector &amp; learning proposals</h2>
              <p>
                Lexical engineering memory (semantic OFF) with provenance, expiry, and human sign-off.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <span className="badge">
                <Database size={12} /> {memoryQ.data?.retrievalMode ?? 'lexical'}
              </span>
              <button
                className="secondary"
                type="button"
                onClick={() => setShowPropose((v) => !v)}
              >
                <Plus size={14} /> Propose memory
              </button>
            </div>
          </div>

          {showPropose && (
            <div className="evidence-body" style={{ borderBottom: '1px solid var(--border)' }}>
              <div className="form-grid">
                <label>
                  Title
                  <input
                    placeholder="e.g. Always validate Zod schemas at route boundary"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                  />
                </label>
                <label>
                  Kind
                  <select
                    value={newKind}
                    onChange={(e) =>
                      setNewKind(
                        e.target.value as 'convention' | 'architecture' | 'gotcha' | 'runbook',
                      )
                    }
                  >
                    <option value="convention">convention</option>
                    <option value="architecture">architecture</option>
                    <option value="gotcha">gotcha</option>
                    <option value="runbook">runbook</option>
                  </select>
                </label>
                <label>
                  Tags (comma-separated)
                  <input
                    placeholder="zod, validation, api"
                    value={newTags}
                    onChange={(e) => setNewTags(e.target.value)}
                  />
                </label>
                <label>
                  Source path (optional)
                  <input
                    placeholder="server/src/middleware/validate.ts"
                    value={newSourcePath}
                    onChange={(e) => setNewSourcePath(e.target.value)}
                  />
                </label>
              </div>
              <label>
                Memory content
                <textarea
                  rows={3}
                  placeholder="Describe the engineering convention, architecture rule, or gotcha…"
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
              </label>
              <div className="button-row">
                <button
                  className="primary"
                  type="button"
                  disabled={
                    proposeMemory.isPending ||
                    newTitle.trim().length < 3 ||
                    newContent.trim().length < 5
                  }
                  onClick={() => proposeMemory.mutate()}
                >
                  Submit proposal
                </button>
              </div>
            </div>
          )}

          <div
            className="filter-pills approval-filters"
            style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}
          >
            {['pending', 'approved', 'stale', 'rejected', 'all'].map((st) => (
              <button
                className={memoryFilter === st ? 'active' : ''}
                onClick={() => setMemoryFilter(st)}
                key={st}
              >
                {st}
              </button>
            ))}
            <div className="search-field" style={{ marginLeft: 'auto', minWidth: 220 }}>
              <Search size={14} />
              <input
                placeholder="Lexical search memory…"
                value={memoryQuery}
                onChange={(e) => setMemoryQuery(e.target.value)}
              />
            </div>
          </div>

          {actionError && <p className="form-error" style={{ margin: 14 }}>{actionError}</p>}

          {memoryQ.isPending ? (
            <SkeletonRows count={4} />
          ) : memoryQ.isError ? (
            <EmptyState
              title="Memory service unavailable"
              detail="Could not load lexical engineering memory items."
            />
          ) : (memoryQ.data?.items.length ?? 0) === 0 ? (
            <EmptyState
              title={`No ${memoryFilter} memory items`}
              detail="Proposals created by agents or engineers appear here with provenance before entering org memory."
            />
          ) : (
            <div className="evidence-body">
              {memoryQ.data!.items.map((m) => (
                <div key={m.id} className="evidence-item">
                  <div className="evidence-item-head">
                    <span
                      className={`evidence-badge ${
                        m.status === 'approved'
                          ? 'evidence-badge--ok'
                          : m.status === 'rejected' || m.status === 'stale'
                            ? 'evidence-badge--fail'
                            : ''
                      }`}
                    >
                      {m.status}
                    </span>
                    <span className="badge">{m.kind}</span>
                    <span className="badge">{m.scope}</span>
                    <strong>{m.title}</strong>
                    <small>
                      <Clock size={11} /> Expires {new Date(m.expiresAt).toLocaleDateString()}
                    </small>
                  </div>

                  {m.status === 'pending' ? (
                    <textarea
                      rows={2}
                      value={memoryEdits[m.id] ?? m.content}
                      onChange={(e) =>
                        setMemoryEdits((prev) => ({ ...prev, [m.id]: e.target.value }))
                      }
                    />
                  ) : (
                    <p style={{ margin: '4px 0', fontSize: 10 }}>{m.content}</p>
                  )}

                  {m.tags.length > 0 && (
                    <div className="evidence-tags">
                      {m.tags.map((tag) => (
                        <code key={tag} className="evidence-pill">
                          #{tag}
                        </code>
                      ))}
                    </div>
                  )}

                  <div className="muted-copy" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    {m.provenance.sourcePath && (
                      <span>
                        Source: <code>{m.provenance.sourcePath}</code>
                      </span>
                    )}
                    {m.provenance.taskId && (
                      <span>
                        Task:{' '}
                        <Link to={`/tasks/${m.provenance.taskId}`}>
                          <code>{m.provenance.taskId.slice(-8)}</code>
                        </Link>
                      </span>
                    )}
                    {m.provenance.note && <span>Note: {m.provenance.note}</span>}
                    {m.decisionReason && <span>Decision note: {m.decisionReason}</span>}
                  </div>

                  {m.status === 'pending' && (
                    <div
                      style={{
                        display: 'flex',
                        gap: 8,
                        alignItems: 'center',
                        marginTop: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <input
                        style={{ flex: 1, minWidth: 180, height: 31 }}
                        placeholder="Decision note for audit log…"
                        value={memoryReasons[m.id] ?? ''}
                        onChange={(e) =>
                          setMemoryReasons((prev) => ({ ...prev, [m.id]: e.target.value }))
                        }
                      />
                      <button
                        className="reject"
                        type="button"
                        disabled={decideMemory.isPending}
                        onClick={() =>
                          decideMemory.mutate({
                            id: m.id,
                            decision: 'reject',
                            reason: memoryReasons[m.id],
                          })
                        }
                      >
                        <X size={14} /> Reject
                      </button>
                      <button
                        className="approve"
                        type="button"
                        disabled={decideMemory.isPending}
                        onClick={() =>
                          decideMemory.mutate({
                            id: m.id,
                            decision: 'approve',
                            reason: memoryReasons[m.id],
                            editedContent: memoryEdits[m.id],
                          })
                        }
                      >
                        <Check size={14} /> Approve
                      </button>
                    </div>
                  )}

                  {m.status === 'approved' && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                      <button
                        className="secondary"
                        type="button"
                        disabled={staleMemory.isPending}
                        onClick={() => staleMemory.mutate({ id: m.id, refresh: false })}
                      >
                        Mark stale
                      </button>
                    </div>
                  )}

                  {m.status === 'stale' && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                      <button
                        className="secondary"
                        type="button"
                        disabled={staleMemory.isPending}
                        onClick={() => staleMemory.mutate({ id: m.id, refresh: true })}
                      >
                        <RefreshCw size={13} /> Refresh 90d
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>
      ) : (
        <Card className="approval-card">
          <div className="filter-pills approval-filters">
            {['pending', 'approved', 'rejected', 'all'].map((item) => (
              <button
                className={filter === item ? 'active' : ''}
                onClick={() => setFilter(item)}
                key={item}
              >
                {item}
              </button>
            ))}
          </div>

          {actionError && <p className="form-error" style={{ marginBottom: 12 }}>{actionError}</p>}

          {approvals.isPending ? (
            <SkeletonRows count={4} />
          ) : approvals.isError ? (
            <EmptyState
              title="Approvals unavailable"
              detail="The approval service could not be reached. No sensitive action can be authorized from this view."
            />
          ) : items.length === 0 ? (
            <EmptyState title={`No ${filter} approvals`} />
          ) : (
            <div className="approval-list">
              {items.map((item) => (
                <article key={item.id}>
                  <div className="approval-main">
                    <span className="risk-icon">
                      <ShieldAlert size={18} />
                    </span>
                    <div>
                      <span className={`risk-badge risk-${item.risk}`}>
                        {item.risk.replace(/_/g, ' ')}
                      </span>{' '}
                      <span className="badge">{item.status}</span>
                      <h3>{item.action}</h3>
                      <p>
                        <Link to={`/tasks/${item.taskId}`}>
                          <code>{item.taskId}</code>
                        </Link>{' '}
                        · Requested{' '}
                        {item.createdAt
                          ? new Date(item.createdAt).toLocaleString()
                          : 'at an unavailable time'}
                        {item.decidedVia ? ` · Decided via ${item.decidedVia}` : ''}
                      </p>
                    </div>
                  </div>
                  {item.status === 'pending' && (
                    <>
                      <label>
                        Decision reason
                        <input
                          placeholder="Add a reason for the audit log…"
                          value={reasons[item.id] ?? ''}
                          onChange={(e) =>
                            setReasons((prev) => ({ ...prev, [item.id]: e.target.value }))
                          }
                        />
                      </label>
                      <div className="approval-actions">
                        <button
                          className="reject"
                          disabled={decide.isPending}
                          onClick={() =>
                            decide.mutate({
                              id: item.id,
                              decision: 'rejected',
                              reason: reasons[item.id],
                            })
                          }
                        >
                          <X size={14} /> Reject
                        </button>
                        <button
                          className="approve"
                          disabled={decide.isPending}
                          onClick={() =>
                            decide.mutate({
                              id: item.id,
                              decision: 'approved',
                              reason: reasons[item.id],
                            })
                          }
                        >
                          <Check size={14} /> Approve
                        </button>
                      </div>
                    </>
                  )}
                </article>
              ))}
            </div>
          )}
        </Card>
      )}
    </>
  )
}
