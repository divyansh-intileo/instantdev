import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, Check, GitBranch, ShieldCheck, Users } from 'lucide-react'
import { useNavigate } from 'react-router'
import { apiFetch } from '../../lib/api'

const steps = ['Organization', 'First team', 'Connect repo', 'Model routing']

export function OnboardingPage() {
  const navigate = useNavigate()
  const [step, setStep] = useState(0)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState('developer')
  const [inviteToken, setInviteToken] = useState('')
  const [teamName, setTeamName] = useState('Product Engineering')
  const [tokenBudget, setTokenBudget] = useState('10000000')
  const [usdBudget, setUsdBudget] = useState('500')
  const [projectName, setProjectName] = useState('main-repo')
  const [repoRemote, setRepoRemote] = useState('org/main-repo')
  const [createdTeamId, setCreatedTeamId] = useState('')
  const [error, setError] = useState('')

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: () => apiFetch<{ org: { id: string; name: string } }>('/v1/auth/me'),
  })

  const sendInvite = async () => {
    if (!inviteEmail.trim() || !meQ.data?.org?.id) return
    setError('')
    try {
      const res = await apiFetch<{ token: string }>(`/v1/orgs/${meQ.data.org.id}/invites`, {
        method: 'POST',
        body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole, teamIds: [] }),
      })
      setInviteToken(res.token)
      setInviteEmail('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create invite')
    }
  }

  const handleContinue = async () => {
    setError('')
    try {
      if (step === 1) {
        const t = await apiFetch<{ id: string }>('/v1/teams', {
          method: 'POST',
          body: JSON.stringify({
            name: teamName.trim() || 'Engineering',
            budget: {
              tokens: Number(tokenBudget) || 10_000_000,
              usd: Number(usdBudget) || 500,
              period: 'monthly',
            },
          }),
        })
        setCreatedTeamId(t.id)
      } else if (step === 2 && projectName.trim()) {
        const teamsRes = createdTeamId
          ? { teams: [{ id: createdTeamId }] }
          : await apiFetch<{ teams: { id: string }[] }>('/v1/teams')
        const tid = teamsRes.teams[0]?.id
        if (tid) {
          await apiFetch('/v1/projects', {
            method: 'POST',
            body: JSON.stringify({
              name: projectName.trim(),
              teamId: tid,
              repo: { provider: 'github', remoteId: repoRemote.trim() || 'org/repo' },
            }),
          })
        }
      } else if (step === 3) {
        navigate('/')
        return
      }
      setStep((s) => s + 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save step')
    }
  }

  return (
    <main className="onboarding">
      <header className="onboarding-top">
        <a className="auth-brand dark" href="/">
          <span>
            <ShieldCheck size={19} />
          </span>{' '}
          InstantDev
        </a>
        <span>Setup guide · {step + 1} of 4</span>
      </header>
      <div className="stepper">
        {steps.map((label, index) => (
          <div key={label} className={index <= step ? 'active' : ''}>
            <span>{index < step ? <Check size={14} /> : index + 1}</span>
            <p>{label}</p>
          </div>
        ))}
      </div>
      <section className="wizard-card">
        {step === 0 && (
          <>
            <p className="eyebrow">Step 1</p>
            <h1>Build your workspace</h1>
            <p className="page-description">
              Organization: <strong>{meQ.data?.org?.name ?? 'Your Org'}</strong>. Invite teammates
              if needed.
            </p>
            <div className="form-grid">
              <label>
                Teammate email
                <input
                  placeholder="engineer@acme.dev"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                />
              </label>
              <label>
                Role
                <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                  <option value="developer">developer</option>
                  <option value="team_lead">team_lead</option>
                  <option value="admin">admin</option>
                  <option value="viewer">viewer</option>
                </select>
              </label>
              <button
                type="button"
                className="secondary invite-button"
                onClick={() => void sendInvite()}
              >
                <Users size={15} /> Add invite
              </button>
            </div>
            {inviteToken && (
              <div className="invite-link">
                <span>
                  <small>Invite token</small>
                  <code>{inviteToken}</code>
                </span>
              </div>
            )}
          </>
        )}
        {step === 1 && (
          <>
            <p className="eyebrow">Step 2</p>
            <h1>Create your first team</h1>
            <p className="page-description">
              Budgets are guardrails, not goals. Agents pause before they exceed either limit.
            </p>
            <div className="form-stack large">
              <label>
                Team name
                <input value={teamName} onChange={(e) => setTeamName(e.target.value)} />
              </label>
              <div className="split-fields">
                <label>
                  Monthly token budget
                  <input
                    type="number"
                    value={tokenBudget}
                    onChange={(e) => setTokenBudget(e.target.value)}
                  />
                </label>
                <label>
                  Monthly spend limit (USD)
                  <input
                    type="number"
                    value={usdBudget}
                    onChange={(e) => setUsdBudget(e.target.value)}
                  />
                </label>
              </div>
            </div>
          </>
        )}
        {step === 2 && (
          <>
            <p className="eyebrow">Step 3</p>
            <h1>Connect a project</h1>
            <p className="page-description">
              Create your first project and link a GitHub repository.
            </p>
            <div className="form-stack large">
              <label>
                Project name
                <input value={projectName} onChange={(e) => setProjectName(e.target.value)} />
              </label>
              <label>
                <GitBranch size={14} /> GitHub owner/repo
                <input value={repoRemote} onChange={(e) => setRepoRemote(e.target.value)} />
              </label>
            </div>
          </>
        )}
        {step === 3 && (
          <>
            <p className="eyebrow">Step 4</p>
            <h1>Model guardrails ready</h1>
            <p className="page-description">
              Claude, Antigravity/Gemini (`gemini-*`), and Local LLMs (`local-*`) are enabled in
              your default org policy. You can customize rules anytime in Settings.
            </p>
          </>
        )}
        {error && <p className="form-error">{error}</p>}
        <footer className="wizard-footer">
          <button
            className="secondary"
            disabled={step === 0}
            onClick={() => setStep(step - 1)}
          >
            <ArrowLeft size={15} /> Back
          </button>
          <button className="primary" onClick={() => void handleContinue()}>
            {step === 3 ? 'Enter control plane' : 'Continue'} <ArrowRight size={15} />
          </button>
        </footer>
      </section>
    </main>
  )
}
