import type { ReactNode } from 'react'
import { AlertCircle, Check, Copy, LoaderCircle } from 'lucide-react'

export type Status =
  | 'running'
  | 'awaiting_approval'
  | 'blocked_model_limit'
  | 'paused_offline'
  | 'verified'
  | 'failed'

export function StatusPill({ status }: { status: Status }) {
  return (
    <span className={`status status--${status}`}>
      <span className="status__dot" />
      {status.replace(/_/g, ' ')}
    </span>
  )
}

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string
  title: string
  description?: string
  actions?: ReactNode
}) {
  return (
    <header className="page-header">
      <div>
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        {description && <p className="page-description">{description}</p>}
      </div>
      {actions && <div className="header-actions">{actions}</div>}
    </header>
  )
}

export function Card({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return <section className={`card ${className}`}>{children}</section>
}

export function EmptyState({
  title = 'Unavailable',
  detail = 'This telemetry is not available from the connected control plane.',
}: {
  title?: string
  detail?: string
}) {
  return (
    <div className="empty">
      <AlertCircle size={18} />
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
    </div>
  )
}

export function SkeletonRows({ count = 3 }: { count?: number }) {
  return (
    <div className="skeleton-rows" aria-label="Loading">
      {Array.from({ length: count }, (_, index) => (
        <span key={index} />
      ))}
    </div>
  )
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const copy = async (element: HTMLButtonElement) => {
    await navigator.clipboard.writeText(value)
    element.dataset.copied = 'true'
    window.setTimeout(() => delete element.dataset.copied, 1400)
  }
  return (
    <button className="copy-button" onClick={(event) => void copy(event.currentTarget)}>
      <Copy size={14} className="copy-default" />
      <Check size={14} className="copy-success" />
      <span className="copy-label">{label}</span>
      <span className="copied-label">Copied</span>
    </button>
  )
}

export function LoadingButton({
  loading,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean }) {
  return (
    <button {...props} disabled={loading || props.disabled}>
      {loading && <LoaderCircle className="spin" size={15} />}
      {children}
    </button>
  )
}

export function Progress({ value, tone = 'indigo' }: { value: number; tone?: 'indigo' | 'green' }) {
  return (
    <div className="progress">
      <span className={`progress__fill progress__fill--${tone}`} style={{ width: `${value}%` }} />
    </div>
  )
}
