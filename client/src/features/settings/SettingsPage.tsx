import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Download,
  KeyRound,
  Laptop,
  ListFilter,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react'
import { Link } from 'react-router'
import { apiFetch } from '../../lib/api'
import { Card, EmptyState, PageHeader, SkeletonRows } from '../../components/ui'

const tabs = [
  { label: 'Devices', icon: Laptop },
  { label: 'Projects & teams', icon: ListFilter },
  { label: 'Team & RBAC', icon: Users },
  { label: 'Policies & routing', icon: SlidersHorizontal },
  { label: 'MFA setup', icon: KeyRound },
  { label: 'Audit log', icon: ShieldCheck },
]

export function SettingsPage() {
  const [tab, setTab] = useState(0)
  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Settings"
        description="Manage access, guardrails, routing, and workspace security."
      />
      <div className="settings-layout">
        <nav className="settings-nav">
          {tabs.map((item, index) => (
            <button
              className={tab === index ? 'active' : ''}
              onClick={() => setTab(index)}
              key={item.label}
            >
              <item.icon size={16} /> {item.label}
            </button>
          ))}
        </nav>
        <div className="settings-content">
          {tab === 0 && <Devices />}
          {tab === 1 && <Projects />}
          {tab === 2 && <Team />}
          {tab === 3 && <Routing />}
          {tab === 4 && <Mfa />}
          {tab === 5 && <Audit />}
        </div>
      </div>
    </>
  )
}

function Devices() {
  const qc = useQueryClient()
  const devices = useQuery({
    queryKey: ['devices'],
    queryFn: () =>
      apiFetch<{
        devices: {
          id: string
          name: string
          os?: string
          lastSeenAt?: string
          revokedAt?: string | null
        }[]
      }>('/v1/devices'),
  })

  const revoke = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/devices/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['devices'] }),
  })

  return (
    <Card>
      <div className="section-heading settings-heading">
        <div>
          <h2>Authorized devices</h2>
          <p>CLI sessions with access to this workspace.</p>
        </div>
        <Link className="primary" to="/device">
          <Plus size={14} /> Approve device
        </Link>
      </div>
      {devices.isPending ? (
        <SkeletonRows />
      ) : devices.data?.devices.length ? (
        <div className="device-list">
          {devices.data.devices.map((device) => (
            <div key={device.id}>
              <span className="device-type">
                <Laptop size={18} />
              </span>
              <span>
                <strong>{device.name}</strong>
                <small>
                  {device.os ?? 'OS unavailable'} ·{' '}
                  {device.lastSeenAt
                    ? new Date(device.lastSeenAt).toLocaleString()
                    : 'Last seen unavailable'}
                </small>
              </span>
              {device.revokedAt ? (
                <span className="badge">Revoked</span>
              ) : (
                <button
                  className="danger-text"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(device.id)}
                >
                  Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="No authorized devices"
          detail="Run 'instantdev login' in your terminal to link a device."
        />
      )}
    </Card>
  )
}

function Projects() {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [teamName, setTeamName] = useState('')
  const [teamBudgetUsd, setTeamBudgetUsd] = useState('100')

  const teamsQ = useQuery({
    queryKey: ['teams'],
    queryFn: () =>
      apiFetch<{
        teams: { id: string; name: string; budget?: { usd: number; tokens: number; period: string } }[]
      }>('/v1/teams'),
  })
  const projectsQ = useQuery({
    queryKey: ['projects'],
    queryFn: () =>
      apiFetch<{ projects: { id: string; name: string; teamId: string }[] }>('/v1/projects'),
  })

  const createTeam = useMutation({
    mutationFn: () =>
      apiFetch('/v1/teams', {
        method: 'POST',
        body: JSON.stringify({
          name: teamName.trim(),
          budget: { usd: Number(teamBudgetUsd) || 100, tokens: 1_000_000, period: 'monthly' },
        }),
      }),
    onSuccess: () => {
      setTeamName('')
      void qc.invalidateQueries({ queryKey: ['teams'] })
      void qc.invalidateQueries({ queryKey: ['budgets'] })
    },
  })

  const createProject = useMutation({
    mutationFn: () =>
      apiFetch('/v1/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          teamId: teamsQ.data?.teams[0]?.id,
        }),
      }),
    onSuccess: () => {
      setName('')
      void qc.invalidateQueries({ queryKey: ['projects'] })
    },
  })

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <Card>
        <div className="section-heading settings-heading">
          <div>
            <h2>Teams & budgets</h2>
            <p>Group members and enforce monthly spend caps.</p>
          </div>
        </div>
        <div className="invite-inline">
          <input
            placeholder="New team name…"
            value={teamName}
            onChange={(e) => setTeamName(e.target.value)}
          />
          <input
            type="number"
            placeholder="USD / mo"
            value={teamBudgetUsd}
            onChange={(e) => setTeamBudgetUsd(e.target.value)}
            style={{ maxWidth: 120 }}
          />
          <button
            className="primary"
            disabled={!teamName.trim() || createTeam.isPending}
            onClick={() => createTeam.mutate()}
          >
            <Plus size={14} /> New team
          </button>
        </div>
        <div className="device-list">
          {(teamsQ.data?.teams ?? []).map((t) => (
            <div key={t.id}>
              <span>
                <strong>{t.name}</strong>
                <small>
                  Budget: ${t.budget?.usd ?? 100}/{t.budget?.period ?? 'monthly'}
                </small>
              </span>
              <span className="badge">Team</span>
            </div>
          ))}
        </div>
      </Card>

      <Card>
        <div className="section-heading settings-heading">
          <div>
            <h2>Projects</h2>
            <p>Organize repositories and apply separate spend guardrails.</p>
          </div>
        </div>
        <div className="invite-inline">
          <input
            placeholder="New project name…"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            className="primary"
            disabled={!name.trim() || !teamsQ.data?.teams[0]?.id || createProject.isPending}
            onClick={() => createProject.mutate()}
          >
            <Plus size={14} /> New project
          </button>
        </div>
        {projectsQ.isPending ? (
          <SkeletonRows />
        ) : projectsQ.data?.projects.length ? (
          <div className="device-list">
            {projectsQ.data.projects.map((p) => (
              <div key={p.id}>
                <span>
                  <strong>{p.name}</strong>
                  <small>
                    <code>{p.id}</code>
                  </small>
                </span>
                <span className="badge">Active</span>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState title="No projects yet" detail="Create your first project above." />
        )}
      </Card>
    </div>
  )
}

function Team() {
  const qc = useQueryClient()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('developer')
  const [inviteMsg, setInviteMsg] = useState('')

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: () => apiFetch<{ org: { id: string }; role: string }>('/v1/auth/me'),
  })
  const membersQ = useQuery({
    queryKey: ['memberships'],
    queryFn: () =>
      apiFetch<{
        memberships: { id: string; userId?: string; email?: string; name?: string; role: string }[]
      }>('/v1/memberships'),
  })

  const invite = useMutation({
    mutationFn: () =>
      apiFetch<{ token: string }>(`/v1/orgs/${meQ.data?.org?.id}/invites`, {
        method: 'POST',
        body: JSON.stringify({ email, role, teamIds: [] }),
      }),
    onSuccess: (res) => {
      setEmail('')
      setInviteMsg(`Invite created! Token: ${res.token}`)
    },
  })

  const updateRole = useMutation({
    mutationFn: ({ id, nextRole }: { id: string; nextRole: string }) =>
      apiFetch(`/v1/memberships/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: nextRole }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['memberships'] }),
  })

  const resetMemberMfa = useMutation({
    mutationFn: (userId: string) =>
      apiFetch('/v1/auth/mfa/org-recovery', {
        method: 'POST',
        body: JSON.stringify({ userId }),
      }),
    onSuccess: () => {
      setInviteMsg('Member MFA reset & lockout recovered (recorded in audit log).')
    },
  })

  return (
    <Card>
      <div className="section-heading settings-heading">
        <div>
          <h2>Team & role access</h2>
          <p>Invite teammates and assign the least privilege they need.</p>
        </div>
      </div>
      <div className="invite-inline">
        <input
          placeholder="teammate@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="developer">developer</option>
          <option value="team_lead">team_lead</option>
          <option value="admin">admin</option>
          <option value="auditor">auditor</option>
          <option value="viewer">viewer</option>
        </select>
        <button
          className="primary"
          disabled={!email.trim() || !meQ.data?.org?.id || invite.isPending}
          onClick={() => invite.mutate()}
        >
          Send invite
        </button>
      </div>
      {inviteMsg && <p className="muted" style={{ marginBottom: 12 }}>{inviteMsg}</p>}
      {membersQ.isPending ? (
        <SkeletonRows />
      ) : membersQ.data?.memberships.length ? (
        <div className="device-list">
          {membersQ.data.memberships.map((m) => (
            <div key={m.id}>
              <span>
                <strong>{m.name ?? m.email}</strong>
                <small>{m.email}</small>
              </span>
              <select
                value={m.role}
                onChange={(e) => updateRole.mutate({ id: m.id, nextRole: e.target.value })}
              >
                {['owner', 'admin', 'team_lead', 'developer', 'auditor', 'viewer'].map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              {m.userId && (meQ.data?.role === 'owner' || meQ.data?.role === 'admin') && (
                <button
                  type="button"
                  className="secondary"
                  disabled={resetMemberMfa.isPending}
                  onClick={() => resetMemberMfa.mutate(m.userId!)}
                  title="Org lockout recovery (N-006): reset member MFA"
                >
                  Reset MFA
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <EmptyState title="Member directory unavailable" />
      )}
    </Card>
  )
}

type RoutingRule = {
  taskType: string
  preferredModel: string
  allowCache: boolean
  allowLimitFallback: boolean
}

const TASK_CATEGORIES = [
  'planning',
  'frontend',
  'backend',
  'bug_fix',
  'security_audit',
  'docs',
  'general',
] as const

function Routing() {
  const qc = useQueryClient()
  const [newModel, setNewModel] = useState('')
  const [draftRules, setDraftRules] = useState<Record<string, RoutingRule> | null>(null)
  const [savedBanner, setSavedBanner] = useState('')

  const modelsQ = useQuery({
    queryKey: ['models'],
    queryFn: () =>
      apiFetch<{ models: Array<{ model: string; provider: string; approved: boolean }> }>(
        '/v1/models',
      ),
  })

  const policiesQ = useQuery({
    queryKey: ['policies'],
    queryFn: () =>
      apiFetch<{
        policies: Array<{
          version: number
          rules: {
            allowedModels: string[]
            maxTokensPerPrompt: number
            maxCostUsdPerTask: number
            allowResponseCache: boolean
            taskRoutingRules?: RoutingRule[]
          }
        }>
      }>('/v1/policies'),
  })

  const savePolicy = useMutation({
    mutationFn: (rules: Record<string, unknown>) =>
      apiFetch<{ version: number }>('/v1/policies', {
        method: 'PUT',
        body: JSON.stringify({ scope: 'org', rules }),
      }),
    onSuccess: (res) => {
      setSavedBanner(`Saved policy v${res.version}`)
      void qc.invalidateQueries({ queryKey: ['policies'] })
    },
  })

  const latest = policiesQ.data?.policies[0]
  const registeredModels = (modelsQ.data?.models ?? []).map((m) => m.model)
  const selectableModels = Array.from(
    new Set([
      ...registeredModels,
      ...(latest?.rules.allowedModels ?? []).filter((m) => !m.includes('*')),
    ]),
  )

  const currentMap: Record<string, RoutingRule> = {}
  for (const r of latest?.rules.taskRoutingRules ?? []) {
    currentMap[r.taskType] = r
  }
  const activeMap = draftRules ?? currentMap

  const updateRule = (taskType: string, patch: Partial<RoutingRule>) => {
    setSavedBanner('')
    const prev = activeMap[taskType] ?? {
      taskType,
      preferredModel: '',
      allowCache: true,
      allowLimitFallback: taskType !== 'security_audit',
    }
    setDraftRules({
      ...activeMap,
      [taskType]: { ...prev, ...patch },
    })
  }

  const persistRules = () => {
    if (!latest) return
    const taskRoutingRules = Object.values(activeMap).filter((r) => Boolean(r.preferredModel))
    savePolicy.mutate({
      ...latest.rules,
      taskRoutingRules,
    })
    setDraftRules(null)
  }

  return (
    <Card>
      <div className="section-heading settings-heading">
        <div>
          <h2>Policies & task-to-model routing</h2>
          <p>
            Allow models and map each prompt task type to a preferred provider model (enabled via{' '}
            <code>/model auto</code> in CLI).
          </p>
        </div>
        {latest && (
          <button
            className="primary"
            disabled={savePolicy.isPending}
            onClick={persistRules}
          >
            Save routing rules
          </button>
        )}
      </div>
      {latest ? (
        <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            {latest.rules.allowedModels.map((m) => (
              <span className="badge" key={m}>
                <code>{m}</code>
              </span>
            ))}
          </div>
          <div className="invite-inline">
            <input
              placeholder="Add model ID or wildcard (e.g. gemini-*)"
              value={newModel}
              onChange={(e) => setNewModel(e.target.value)}
            />
            <button
              className="primary"
              disabled={!newModel.trim() || savePolicy.isPending}
              onClick={() => {
                savePolicy.mutate({
                  ...latest.rules,
                  allowedModels: Array.from(
                    new Set([...latest.rules.allowedModels, newModel.trim()]),
                  ),
                })
                setNewModel('')
              }}
            >
              <Plus size={14} /> Allow model
            </button>
          </div>

          <div className="rule-builder" style={{ marginTop: 16 }}>
            <div className="rule-head">
              <span>Task type</span>
              <span>Primary model</span>
              <span>Cache</span>
              <span>Limit fallback</span>
            </div>
            {TASK_CATEGORIES.map((type) => {
              const rule = activeMap[type]
              return (
                <div className="rule-row" key={type}>
                  <code>{type}</code>
                  <select
                    value={rule?.preferredModel ?? ''}
                    onChange={(e) => updateRule(type, { preferredModel: e.target.value })}
                  >
                    <option value="">Default (no override)</option>
                    {selectableModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <input
                    type="checkbox"
                    checked={rule?.allowCache ?? true}
                    onChange={(e) => updateRule(type, { allowCache: e.target.checked })}
                  />
                  <input
                    type="checkbox"
                    checked={rule?.allowLimitFallback ?? type !== 'security_audit'}
                    onChange={(e) => updateRule(type, { allowLimitFallback: e.target.checked })}
                  />
                </div>
              )
            })}
          </div>
          {savedBanner && <p className="muted" style={{ marginTop: 10 }}>{savedBanner}</p>}
        </>
      ) : (
        <EmptyState title="Policies unavailable" />
      )}
      <div className="policy-note">
        <ShieldCheck size={17} />
        <span>
          <strong>Deny by default</strong>Tasks pause when no approved model or policy matches.
        </span>
      </div>
    </Card>
  )
}

function Mfa() {
  const qc = useQueryClient()
  const [setupData, setSetupData] = useState<{ secret: string; uri: string } | null>(null)
  const [code, setCode] = useState('')
  const [disableCode, setDisableCode] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: () =>
      apiFetch<{ user?: { mfaEnabled?: boolean } }>('/v1/auth/me'),
  })

  const mfaEnabled = Boolean(meQ.data?.user?.mfaEnabled)

  const startSetup = async () => {
    setError('')
    setStatus('')
    try {
      const res = await apiFetch<{ secret: string; uri: string }>('/v1/auth/mfa/setup', {
        method: 'POST',
      })
      setSetupData(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start MFA setup')
    }
  }

  const enableMfa = async () => {
    setError('')
    try {
      const res = await apiFetch<{ mfaEnabled: boolean; recoveryCodes?: string[] }>(
        '/v1/auth/mfa/enable',
        {
          method: 'POST',
          body: JSON.stringify({ code: code.trim() }),
        },
      )
      setRecoveryCodes(res.recoveryCodes ?? [])
      setSetupData(null)
      setCode('')
      setStatus('TOTP two-factor authentication is now enabled. Save your recovery codes below.')
      void qc.invalidateQueries({ queryKey: ['me'] })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid TOTP code')
    }
  }

  const disableMfa = async () => {
    setError('')
    try {
      await apiFetch('/v1/auth/mfa/disable', {
        method: 'POST',
        body: JSON.stringify({ code: disableCode.trim() }),
      })
      setDisableCode('')
      setRecoveryCodes([])
      setStatus('TOTP two-factor authentication has been disabled.')
      void qc.invalidateQueries({ queryKey: ['me'] })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Valid TOTP or recovery code required')
    }
  }

  return (
    <Card>
      <div className="section-heading settings-heading">
        <div>
          <h2>Multi-factor authentication</h2>
          <p>Require a time-based one-time password when signing in.</p>
        </div>
        <span className={`badge ${mfaEnabled ? 'evidence-badge--ok' : ''}`}>
          {mfaEnabled ? 'MFA Enabled' : 'MFA Disabled'}
        </span>
      </div>
      <div className="mfa-setup">
        <div className="qr-placeholder">
          <KeyRound size={31} />
          <span style={{ wordBreak: 'break-all', textAlign: 'center', padding: '0 8px' }}>
            {setupData
              ? `Secret: ${setupData.secret}`
              : mfaEnabled
                ? 'TOTP active on account'
                : 'Secret available after setup'}
          </span>
        </div>
        <div>
          <h3>{mfaEnabled ? 'Manage two-factor authentication' : 'Protect your account with TOTP'}</h3>
          {!mfaEnabled ? (
            <>
              <ol>
                <li>Click Begin MFA setup</li>
                <li>Add the generated secret/URI in your authenticator app</li>
                <li>Enter the six-digit code to verify and generate recovery codes</li>
              </ol>
              {!setupData ? (
                <button className="primary" onClick={() => void startSetup()}>
                  Begin MFA setup
                </button>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <code style={{ fontSize: 10, wordBreak: 'break-all' }}>{setupData.uri}</code>
                  <div className="invite-inline">
                    <input
                      placeholder="000000"
                      maxLength={6}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                    />
                    <button className="primary" onClick={() => void enableMfa()}>
                      Enable MFA
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p className="muted-copy">
                Your account is protected by TOTP MFA. If you lose your device, use a recovery code
                or ask an org owner/admin to run Org Lockout Recovery in the Team tab.
              </p>
              <div className="invite-inline">
                <input
                  placeholder="TOTP or recovery code"
                  maxLength={12}
                  value={disableCode}
                  onChange={(e) => setDisableCode(e.target.value)}
                />
                <button className="reject" onClick={() => void disableMfa()}>
                  Disable MFA
                </button>
              </div>
            </div>
          )}

          {recoveryCodes.length > 0 && (
            <div className="evidence-item" style={{ marginTop: 12 }}>
              <strong>One-time recovery codes (save now — shown once)</strong>
              <div className="evidence-tags">
                {recoveryCodes.map((rc) => (
                  <code key={rc} className="evidence-pill">
                    {rc}
                  </code>
                ))}
              </div>
            </div>
          )}
          {status && <p style={{ marginTop: 8 }}>{status}</p>}
          {error && <p className="form-error">{error}</p>}
        </div>
      </div>
    </Card>
  )
}

function Audit() {
  const [search, setSearch] = useState('')
  const auditQ = useQuery({
    queryKey: ['audit'],
    queryFn: () =>
      apiFetch<{
        logs: Array<{
          _id: string
          actor: string
          action: string
          resource: string
          outcome: string
          at: string
        }>
      }>('/v1/audit'),
  })

  const filtered = (auditQ.data?.logs ?? []).filter(
    (l) =>
      l.action.toLowerCase().includes(search.toLowerCase()) ||
      l.resource.toLowerCase().includes(search.toLowerCase()) ||
      l.actor.toLowerCase().includes(search.toLowerCase()),
  )

  return (
    <Card>
      <div className="section-heading">
        <div>
          <h2>Audit log</h2>
          <p>Immutable history of human and agent actions.</p>
        </div>
        <a className="secondary" href="/v1/audit/export" download="audit.ndjson">
          <Download size={14} /> Export NDJSON
        </a>
      </div>
      <label className="search-field">
        <Search size={15} />
        <input
          placeholder="Search actor, action, or resource…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      {auditQ.isPending ? (
        <SkeletonRows />
      ) : filtered.length ? (
        <div className="data-table" style={{ marginTop: 12 }}>
          <div className="table-head">
            <span>Action</span>
            <span>Resource</span>
            <span>Outcome</span>
            <span>Time</span>
          </div>
          {filtered.map((l) => (
            <div className="table-row" key={l._id}>
              <code>{l.action}</code>
              <code>{l.resource}</code>
              <span className="badge">{l.outcome}</span>
              <span>{new Date(l.at).toLocaleString()}</span>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="No audit records"
          detail="Audit records appear as users and agents perform actions."
        />
      )}
    </Card>
  )
}
