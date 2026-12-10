import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, GraduationCap, ShieldAlert, X } from 'lucide-react'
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

export function ApprovalsPage() {
  const qc = useQueryClient()
  const [section, setSection] = useState<'approvals' | 'learning'>('approvals')
  const [filter, setFilter] = useState('pending')
  const [reasons, setReasons] = useState<Record<string, string>>({})
  const [actionError, setActionError] = useState('')

  const approvals = useQuery({
    queryKey: ['approvals'],
    queryFn: () => apiFetch<{ approvals: Approval[] }>('/v1/approvals'),
    refetchInterval: 5000,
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
          <GraduationCap size={16} /> Learning proposals
        </button>
      </div>

      {section === 'learning' ? (
        <Card>
          <div className="section-heading">
            <div>
              <h2>Learning proposals</h2>
              <p>Review suggested changes to agent behavior before they become policy.</p>
            </div>
          </div>
          <EmptyState
            title="No learning proposals"
            detail="Agents have not proposed any durable behavior changes."
          />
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
