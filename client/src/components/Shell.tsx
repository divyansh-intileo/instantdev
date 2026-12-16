import { useEffect, useMemo, useState } from 'react'
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Activity,
  BarChart3,
  CheckSquare2,
  ChevronsLeft,
  Command,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react'
import { Link, Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router'
import { apiFetch } from '../lib/api'

const baseNav = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/approvals', label: 'Approvals', icon: CheckSquare2, isApprovals: true },
  { to: '/usage', label: 'Usage & savings', icon: BarChart3 },
  { to: '/settings', label: 'Settings', icon: Settings },
]

const commands = [
  { label: 'Go to Dashboard', hint: 'G D', path: '/' },
  { label: 'Review Approvals', hint: 'G A', path: '/approvals' },
  { label: 'Open Usage & Savings', hint: 'G U', path: '/usage' },
  { label: 'Open Task IDV-284', hint: 'Task', path: '/tasks/IDV-284' },
  { label: 'Copy install command', hint: 'CLI', copy: `curl -fsSL ${location.origin}/install.sh | sh` },
]

export function Shell() {
  const [collapsed, setCollapsed] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [palette, setPalette] = useState(false)
  const [query, setQuery] = useState('')
  const [theme, setTheme] = useState<'dark' | 'light'>('dark')
  const location = useLocation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const isFetching = useIsFetching()

  const meQ = useQuery({
    queryKey: ['me'],
    queryFn: () =>
      apiFetch<{
        user: { id: string; email: string; name: string } | null
        org: { id: string; name: string; slug: string } | null
        role: string
      }>('/v1/auth/me'),
    retry: false,
  })

  const approvalsQ = useQuery({
    queryKey: ['approvals', 'pending-count'],
    queryFn: () =>
      apiFetch<{ approvals: Array<{ id: string }> }>('/v1/approvals?status=pending'),
    enabled: Boolean(meQ.data?.user),
    refetchInterval: 10_000,
  })

  const filtered = useMemo(
    () => commands.filter((command) => command.label.toLowerCase().includes(query.toLowerCase())),
    [query],
  )

  useEffect(() => {
    setMobileOpen(false)
  }, [location.pathname])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPalette(true)
      }
      if (event.key === 'Escape') setPalette(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const selectCommand = async (command: (typeof commands)[number]) => {
    if (command.path) navigate(command.path)
    if (command.copy) await navigator.clipboard.writeText(command.copy)
    setPalette(false)
  }

  const signOut = async () => {
    await apiFetch('/v1/auth/logout', { method: 'POST' }).catch(() => {})
    await qc.invalidateQueries({ queryKey: ['me'] })
    navigate('/auth', { replace: true })
  }

  if (meQ.isLoading) {
    return <main className="centered-page"><p className="muted">Loading InstantDev…</p></main>
  }

  if (meQ.isError || !meQ.data?.user) {
    return <Navigate to="/auth" replace />
  }

  const user = meQ.data.user
  const org = meQ.data.org
  const pendingCount = approvalsQ.data?.approvals.length ?? 0
  const initials = (user.name || user.email).slice(0, 2).toUpperCase()
  const orgInitials = (org?.name || 'ID').slice(0, 2).toUpperCase()

  return (
    <div className={`app-shell ${collapsed ? 'is-collapsed' : ''}`} data-theme={theme}>
      <aside className={`sidebar ${mobileOpen ? 'is-open' : ''}`}>
        <div className="brand">
          <Link to="/" className="brand__mark" aria-label="InstantDev home">
            <Activity size={19} />
          </Link>
          <div className="brand__copy">
            <strong>InstantDev</strong>
            <span>Control plane</span>
          </div>
          <button className="sidebar-close" onClick={() => setMobileOpen(false)} aria-label="Close menu">
            <X size={18} />
          </button>
        </div>

        <button className="org-switcher">
          <span className="org-avatar">{orgInitials}</span>
          <span className="org-copy">
            <strong>{org?.name ?? 'Workspace'}</strong>
            <small>{meQ.data.role}</small>
          </span>
          <span className="chevrons">⌃⌄</span>
        </button>

        <nav className="primary-nav" aria-label="Primary navigation">
          <p className="nav-label">Workspace</p>
          {baseNav.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) => (isActive ? 'active' : '')}
            >
              <item.icon size={17} />
              <span>{item.label}</span>
              {item.isApprovals && pendingCount > 0 && <b className="nav-count">{pendingCount}</b>}
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <button className="command-trigger" onClick={() => setPalette(true)}>
            <Command size={16} /><span>Quick search</span><kbd>⌘ K</kbd>
          </button>
          <div className="user-card">
            <span className="avatar">{initials}</span>
            <span className="user-copy"><strong>{user.name}</strong><small>{user.email}</small></span>
            <button className="icon-button" onClick={() => void signOut()} title="Sign out" aria-label="Sign out">
              <LogOut size={14} />
            </button>
          </div>
        </div>
        <button className="collapse-button" onClick={() => setCollapsed((value) => !value)} aria-label="Collapse sidebar">
          <ChevronsLeft size={15} />
        </button>
      </aside>

      {mobileOpen && <button className="scrim" onClick={() => setMobileOpen(false)} aria-label="Close menu" />}
      <div className="main-column">
        {isFetching > 0 && <div className="top-loader" aria-hidden="true" />}
        <header className="topbar">
          <button className="mobile-menu" onClick={() => setMobileOpen(true)} aria-label="Open menu"><Menu size={19} /></button>
          <div className="environment"><span /> Production control plane</div>
          <div className="topbar-actions">
            <button className="icon-button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label="Toggle theme">
              {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button className="icon-button notification" aria-label="Notifications"><ShieldCheck size={17} /><i /></button>
          </div>
        </header>
        <main className="page"><Outlet /></main>
      </div>

      {palette && (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => setPalette(false)}>
          <div className="command-palette" role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(event) => event.stopPropagation()}>
            <div className="command-search"><Search size={18} /><input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Jump to a page, task, or command…" /><kbd>ESC</kbd></div>
            <div className="command-results">
              <p>Commands</p>
              {filtered.map((command) => (
                <button key={command.label} onClick={() => void selectCommand(command)}>
                  <span>{command.label}</span><kbd>{command.hint}</kbd>
                </button>
              ))}
            </div>
            <footer><span>↑↓ Navigate</span><span>↵ Select</span></footer>
          </div>
        </div>
      )}
    </div>
  )
}
