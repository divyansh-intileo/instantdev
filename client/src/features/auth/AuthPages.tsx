import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Navigate, useNavigate, useSearchParams } from 'react-router'
import { CheckCircle2, Eye, EyeOff, Laptop, LockKeyhole, ShieldCheck } from 'lucide-react'
import { apiFetch } from '../../lib/api'
import { LoadingButton } from '../../components/ui'

export function AuthPage() {
  const [search] = useSearchParams()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [tab, setTab] = useState<'signin' | 'signup'>('signin')
  const [showPassword, setShowPassword] = useState(false)
  const [mfa, setMfa] = useState(false)
  const [savedCreds, setSavedCreds] = useState<{ email: string; password: string } | null>(null)
  const [totpCode, setTotpCode] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const code = search.get('code')

  const oidcQ = useQuery({
    queryKey: ['oidc-providers'],
    queryFn: () => apiFetch<{ google: boolean; microsoft: boolean }>('/v1/auth/oidc/providers'),
  })

  const startOidc = (provider: 'google' | 'microsoft') => {
    setError('')
    if (oidcQ.data?.[provider]) {
      window.location.href = `/v1/auth/oidc/${provider}/start`
      return
    }
    setError(
      `OIDC SSO (${provider}) is not configured on the server. Set OIDC_${provider.toUpperCase()}_CLIENT_ID & SECRET or sign in with email/password.`,
    )
  }

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setLoading(true)
    setError('')
    const raw = Object.fromEntries(new FormData(event.currentTarget))
    const email = String(raw.email ?? '')
    const password = String(raw.password ?? '')
    const name = String(raw.name ?? '')
    const orgName = String(raw.orgName ?? '').trim()

    try {
      if (tab === 'signin') {
        await apiFetch('/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        })
        await qc.invalidateQueries({ queryKey: ['me'] })
        navigate(code ? `/device?code=${encodeURIComponent(code)}` : '/', { replace: true })
      } else {
        await apiFetch('/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            email,
            password,
            name,
            ...(orgName ? { orgName } : {}),
          }),
        })
        await qc.invalidateQueries({ queryKey: ['me'] })
        navigate(code ? `/device?code=${encodeURIComponent(code)}` : '/onboarding', { replace: true })
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Authentication unavailable'
      if (msg.toLowerCase().includes('totp')) {
        setSavedCreds({ email, password })
        setMfa(true)
      } else {
        setError(msg)
      }
    } finally {
      setLoading(false)
    }
  }

  const submitMfa = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!savedCreds) return
    setLoading(true)
    setError('')
    try {
      await apiFetch('/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ ...savedCreds, totpCode: totpCode.trim() }),
      })
      await qc.invalidateQueries({ queryKey: ['me'] })
      navigate(code ? `/device?code=${encodeURIComponent(code)}` : '/', { replace: true })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Invalid TOTP code')
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="auth-layout">
      <section className="auth-story">
        <a className="auth-brand" href="/"><span><ShieldCheck size={20} /></span> InstantDev</a>
        <div>
          <p className="eyebrow">AI engineering, governed</p>
          <h1>Ship at machine speed.<br /><em>Stay in control.</em></h1>
          <p>One secure control plane for autonomous coding tasks, human approvals, model spend, and verifiable evidence.</p>
          <div className="proof-list">
            <span><CheckCircle2 size={17} /> Human-in-the-loop by default</span>
            <span><CheckCircle2 size={17} /> Evidence for every change</span>
            <span><CheckCircle2 size={17} /> Enterprise-grade access control</span>
          </div>
        </div>
        <small>© 2026 InstantDev · Security · Privacy</small>
      </section>
      <section className="auth-panel">
        <div className="auth-card">
          {code && <div className="device-banner"><Laptop size={18} /><span><strong>Terminal sign-in requested</strong>Continue to approve device code <code>{code}</code>.</span></div>}
          <header><p className="eyebrow">Welcome to InstantDev</p><h2>{tab === 'signin' ? 'Sign in to your workspace' : 'Create your workspace'}</h2></header>
          <div className="auth-tabs">
            <button type="button" className={tab === 'signin' ? 'active' : ''} onClick={() => { setTab('signin'); setError(''); setMfa(false) }}>Sign in</button>
            <button type="button" className={tab === 'signup' ? 'active' : ''} onClick={() => { setTab('signup'); setError(''); setMfa(false) }}>Create account</button>
          </div>
          <div className="sso-grid">
            <button type="button" onClick={() => startOidc('google')}><span className="google-g">G</span> Google</button>
            <button type="button" onClick={() => startOidc('microsoft')}><span className="microsoft-m">⊞</span> Microsoft</button>
          </div>
          <div className="divider"><span>or continue with email</span></div>
          {!mfa ? (
            <form onSubmit={submit} className="form-stack">
              {tab === 'signup' && (
                <>
                  <label>Full name<input required name="name" type="text" placeholder="Divyansh Singh" /></label>
                  <label>Organization name (optional)<input name="orgName" type="text" placeholder="Acme Labs" /></label>
                </>
              )}
              <label>Email address<input required name="email" type="email" placeholder="you@company.com" /></label>
              <label>Password<div className="password-field"><input required minLength={10} name="password" type={showPassword ? 'text' : 'password'} placeholder="At least 10 characters" /><button type="button" onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div></label>
              {error && <p className="form-error">{error}</p>}
              <LoadingButton className="primary wide" loading={loading}>{tab === 'signin' ? 'Sign in' : 'Create secure workspace'}</LoadingButton>
            </form>
          ) : (
            <form className="mfa-form" onSubmit={submitMfa}>
              <span className="mfa-icon"><LockKeyhole size={22} /></span><h3>Two-factor authentication</h3><p>Enter the six-digit code from your authenticator app or a recovery code.</p>
              <input autoFocus aria-label="TOTP or recovery code" maxLength={12} placeholder="000000 or XXXX-XXXX" value={totpCode} onChange={(e) => setTotpCode(e.target.value)} />
              {error && <p className="form-error">{error}</p>}
              <LoadingButton className="primary wide" loading={loading}>Verify and continue</LoadingButton>
              <button type="button" className="text-button" onClick={() => setMfa(false)}>Back to sign in</button>
            </form>
          )}
          <p className="legal">By continuing, you agree to the Terms of Service and Privacy Policy.</p>
        </div>
      </section>
    </main>
  )
}

export function DeviceApprovePage() {
  const [search] = useSearchParams()
  const code = search.get('code')?.toUpperCase() || ''
  const [manualCode, setManualCode] = useState(code)
  const [state, setState] = useState<'ready' | 'approved' | 'denied'>('ready')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: () => apiFetch<{ user: { email: string } | null }>('/v1/auth/me'),
    retry: false,
  })

  if (meQ.isError || (!meQ.isLoading && !meQ.data?.user)) {
    return <Navigate to={code ? `/auth?code=${encodeURIComponent(code)}` : '/auth'} replace />
  }

  const decide = async (approve: boolean) => {
    const targetCode = (code || manualCode).trim().toUpperCase()
    if (!targetCode) {
      setError('Enter the device code shown in your terminal.')
      return
    }
    setLoading(true)
    setError('')
    try {
      await apiFetch('/v1/auth/device/approve', {
        method: 'POST',
        body: JSON.stringify({ userCode: targetCode, approve }),
      })
      setState(approve ? 'approved' : 'denied')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Failed to authorize device')
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="centered-page">
      <a className="auth-brand dark" href="/"><span><ShieldCheck size={20} /></span> InstantDev</a>
      <section className="device-card">
        {state === 'ready' ? <>
          <div className="device-hero"><span><Laptop size={25} /></span><p className="eyebrow">Device authorization</p><h1>Approve this terminal?</h1><p>Only continue if you initiated this request.</p></div>
          {code ? (
            <div className="terminal-code"><small>One-time code</small><strong>{code}</strong><span>Expires in 10 minutes</span></div>
          ) : (
            <div className="form-stack" style={{ marginBottom: 12 }}>
              <label>Terminal code<input value={manualCode} onChange={(e) => setManualCode(e.target.value)} placeholder="WDJB-MJHT" /></label>
            </div>
          )}
          <dl className="device-details">
            <div><dt>Device</dt><dd>Terminal session</dd></div>
            <div><dt>Account</dt><dd>{meQ.data?.user?.email ?? 'Checking...'}</dd></div>
          </dl>
          <div className="security-note"><ShieldCheck size={18} /><span><strong>Security check</strong>This grants CLI access to your workspace. InstantDev will never ask you to approve a code you didn't request.</span></div>
          {error && <p className="form-error">{error}</p>}
          <div className="button-row">
            <button type="button" className="secondary" disabled={loading} onClick={() => void decide(false)}>Deny</button>
            <LoadingButton className="primary" loading={loading} onClick={() => void decide(true)}>Approve device</LoadingButton>
          </div>
        </> : <div className="device-result"><CheckCircle2 size={32} /><h1>{state === 'approved' ? 'Device approved' : 'Request denied'}</h1><p>{state === 'approved' ? 'You can return to your terminal.' : 'No access was granted to this device.'}</p></div>}
      </section>
      <small className="muted">Signed in as {meQ.data?.user?.email ?? '...'}</small>
    </main>
  )
}
