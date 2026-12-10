import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Bot, CheckCircle2, Clock3, Cpu, Search, Sparkles, Wallet } from 'lucide-react'
import { Link, useNavigate } from 'react-router'
import { apiFetch } from '../../lib/api'
import { Card, CopyButton, EmptyState, PageHeader, SkeletonRows, Status, StatusPill } from '../../components/ui'

type Task = { id: string; title: string; projectId?: string; status: Status; updatedAt?: string }

export function DashboardPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [projectFilter, setProjectFilter] = useState('all')
  const [dismissBanner, setDismissBanner] = useState(false)
  const [newTaskOpen, setNewTaskOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newProjectId, setNewProjectId] = useState('')

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: () => apiFetch<{ user: { name: string } | null }>('/v1/auth/me'),
  })
  const tasksQ = useQuery({
    queryKey: ['tasks'],
    queryFn: () => apiFetch<{ tasks: Task[] }>('/v1/tasks'),
    refetchInterval: 5000,
  })
  const projectsQ = useQuery({
    queryKey: ['projects'],
    queryFn: () => apiFetch<{ projects: Array<{ id: string; name: string }> }>('/v1/projects'),
  })
  const approvalsQ = useQuery({
    queryKey: ['approvals', 'pending-count'],
    queryFn: () => apiFetch<{ approvals: Array<{ id: string }> }>('/v1/approvals?status=pending'),
  })
  const usageQ = useQuery({
    queryKey: ['usage'],
    queryFn: () =>
      apiFetch<{
        totals: {
          tokensIn: number
          tokensOut: number
          costUsd: number
          savedCacheHits: number
          savedContextPruning: number
          savedRollover: number
        }
      }>('/v1/usage'),
  })
  const devicesQ = useQuery({
    queryKey: ['devices'],
    queryFn: () => apiFetch<{ devices: Array<{ id: string; revokedAt: string | null }> }>('/v1/devices'),
  })

  const createTask = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string }>('/v1/tasks', {
        method: 'POST',
        body: JSON.stringify({
          projectId: newProjectId || projectsQ.data?.projects[0]?.id,
          title: newTitle.trim(),
        }),
      }),
    onSuccess: (created) => {
      setNewTaskOpen(false)
      setNewTitle('')
      void qc.invalidateQueries({ queryKey: ['tasks'] })
      navigate(`/tasks/${created.id}`)
    },
  })

  const projectMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of projectsQ.data?.projects ?? []) map.set(p.id, p.name)
    return map
  }, [projectsQ.data])

  const filtered = useMemo(
    () =>
      (tasksQ.data?.tasks ?? []).filter(
        (task) =>
          task.title.toLowerCase().includes(search.toLowerCase()) &&
          (status === 'all' || task.status === status) &&
          (projectFilter === 'all' || task.projectId === projectFilter),
      ),
    [tasksQ.data, search, status, projectFilter],
  )

  const activeDevices = (devicesQ.data?.devices ?? []).filter((d) => !d.revokedAt)
  const totals = usageQ.data?.totals
  const tokensUsed = (totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0)
  const tokensSaved =
    (totals?.savedCacheHits ?? 0) +
    (totals?.savedContextPruning ?? 0) +
    (totals?.savedRollover ?? 0)
  const savedPct =
    tokensUsed + tokensSaved > 0 ? Math.round((tokensSaved / (tokensUsed + tokensSaved)) * 100) : 0
  const firstName = meQ.data?.user?.name?.split(' ')[0] || 'there'

  return (
    <>
      <PageHeader
        eyebrow="Control plane"
        title={`Welcome back, ${firstName}`}
        description="Here’s what your engineering agents are doing right now."
        actions={
          <button
            className="primary"
            disabled={!projectsQ.data?.projects.length}
            onClick={() => setNewTaskOpen(true)}
          >
            <Sparkles size={15} /> New task
          </button>
        }
      />

      {!dismissBanner && devicesQ.isSuccess && activeDevices.length === 0 && (
        <Card className="cli-banner">
          <div className="cli-icon">
            <span>›_</span>
          </div>
          <div className="cli-copy">
            <div>
              <span className="badge badge--indigo">One-time setup</span>
              <h2>Connect your laptop CLI</h2>
              <p>Run tasks from your terminal while policies, approvals, and evidence stay in sync.</p>
            </div>
            <div className="command-lines">
              <code>
                <span>$</span> curl -fsSL {location.origin}/install.sh | sh{' '}
                <CopyButton value={`curl -fsSL ${location.origin}/install.sh | sh`} />
              </code>
              <code>
                <span>$</span> instantdev <CopyButton value="instantdev" />
              </code>
            </div>
          </div>
          <button className="banner-close" aria-label="Dismiss" onClick={() => setDismissBanner(true)}>
            ×
          </button>
        </Card>
      )}

      <div className="kpi-grid">
        <Kpi
          icon={<Bot />}
          label="Tasks"
          value={tasksQ.isError ? '—' : String(tasksQ.data?.tasks.length ?? 0)}
          detail={`${activeDevices.length} active CLI device(s)`}
        />
        <Kpi
          icon={<Clock3 />}
          label="Pending approvals"
          value={approvalsQ.isError ? '—' : String(approvalsQ.data?.approvals.length ?? 0)}
          detail="Require human review"
          tone="amber"
        />
        <Kpi
          icon={<Wallet />}
          label="Spend"
          value={usageQ.isError ? 'Unavailable' : `$${(totals?.costUsd ?? 0).toFixed(4)}`}
          detail={`${tokensUsed.toLocaleString()} tokens used`}
        />
        <Kpi
          icon={<Cpu />}
          label="Tokens saved"
          value={usageQ.isError ? 'Unavailable' : `${savedPct}%`}
          detail={`${tokensSaved.toLocaleString()} via cache & pruning`}
          tone="green"
        />
      </div>

      <Card className="task-card">
        <div className="section-heading">
          <div>
            <h2>Tasks</h2>
            <p>Live work across your organization</p>
          </div>
          <Link to="/usage">
            View usage <ArrowRight size={14} />
          </Link>
        </div>
        <div className="task-toolbar">
          <label className="search-field">
            <Search size={15} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search tasks…"
            />
          </label>
          <div className="filter-pills">
            {['all', 'running', 'awaiting_approval', 'verified', 'failed'].map((value) => (
              <button
                className={status === value ? 'active' : ''}
                onClick={() => setStatus(value)}
                key={value}
              >
                {value.replace(/_/g, ' ')}
              </button>
            ))}
          </div>
          <select
            aria-label="Project filter"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
          >
            <option value="all">All projects</option>
            {(projectsQ.data?.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        {tasksQ.isPending ? (
          <SkeletonRows count={5} />
        ) : tasksQ.isError ? (
          <EmptyState
            title="Tasks unavailable"
            detail="The task service could not be reached. No placeholder telemetry is being shown."
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            title="No tasks found"
            detail="Create a task from the CLI or adjust your filters."
          />
        ) : (
          <div className="task-list">
            {filtered.map((task) => (
              <Link className="task-row" to={`/tasks/${task.id}`} key={task.id}>
                <span className="task-state-icon">
                  <CheckCircle2 size={16} />
                </span>
                <span className="task-main">
                  <strong>{task.title}</strong>
                  <small>
                    <code>{task.id.slice(-8)}</code> ·{' '}
                    {(task.projectId && projectMap.get(task.projectId)) ?? 'Project'}
                  </small>
                </span>
                <StatusPill status={task.status} />
                <span className="task-time">
                  {task.updatedAt ? new Date(task.updatedAt).toLocaleString() : '—'}
                </span>
                <ArrowRight size={15} />
              </Link>
            ))}
          </div>
        )}
      </Card>

      {newTaskOpen && (
        <div className="modal-backdrop" onMouseDown={() => setNewTaskOpen(false)}>
          <div className="confirm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Create new task</h2>
            <div className="form-stack" style={{ marginTop: 12 }}>
              <label>
                Project
                <select
                  value={newProjectId || projectsQ.data?.projects[0]?.id || ''}
                  onChange={(e) => setNewProjectId(e.target.value)}
                >
                  {(projectsQ.data?.projects ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Task title
                <input
                  autoFocus
                  placeholder="e.g. Add OTP resend limit"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </label>
            </div>
            <div className="button-row" style={{ marginTop: 16 }}>
              <button className="secondary" onClick={() => setNewTaskOpen(false)}>
                Cancel
              </button>
              <button
                className="primary"
                disabled={!newTitle.trim() || createTask.isPending}
                onClick={() => createTask.mutate()}
              >
                Create task
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function Kpi({
  icon,
  label,
  value,
  detail,
  tone = 'indigo',
}: {
  icon: React.ReactNode
  label: string
  value: string
  detail: string
  tone?: string
}) {
  return (
    <Card className="kpi">
      <div className={`kpi-icon kpi-icon--${tone}`}>{icon}</div>
      <span>{label}</span>
      <strong className={value === 'Unavailable' ? 'unavailable-value' : ''}>{value}</strong>
      <small>{detail}</small>
    </Card>
  )
}
