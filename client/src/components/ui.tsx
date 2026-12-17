import { useEffect, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { formatCampusTime } from '../api'

export type Tone = 'accent' | 'ok' | 'warn' | 'err' | 'neutral'

export function CampusClock({ timezone }: { timezone: string }) {
  const [clock, setClock] = useState(() => new Date().toISOString())
  useEffect(() => {
    const id = setInterval(() => setClock(new Date().toISOString()), 1000)
    return () => clearInterval(id)
  }, [])
  return (
    <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
      {formatCampusTime(clock, timezone)} ({timezone})
    </span>
  )
}

export function PageHeader({
  title,
  subtitle,
  breadcrumb,
  actions,
}: {
  title: string
  subtitle?: string
  breadcrumb?: string
  actions?: ReactNode
}) {
  return (
    <div className="page-head">
      <div>
        {breadcrumb && (
          <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--dim)', marginBottom: 2 }}>
            {breadcrumb}
          </div>
        )}
        <h2 className="page-title">{title}</h2>
        {subtitle && <p className="page-sub">{subtitle}</p>}
      </div>
      {actions && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>{actions}</div>}
    </div>
  )
}

const TONE_BORDER: Record<Tone, string> = {
  accent: 'var(--accent-bright)',
  ok: 'var(--emerald)',
  warn: 'var(--amber)',
  err: 'var(--rose)',
  neutral: 'var(--border-strong)',
}

const TONE_VALUE_COLOR: Record<Tone, string> = {
  accent: '#f8fafc',
  ok: '#34d399',
  warn: '#fbbf24',
  err: '#f87171',
  neutral: '#f8fafc',
}

export function StatCard({
  label,
  value,
  sub,
  tone = 'accent',
}: {
  label: string
  value: string | number
  sub?: string
  tone?: Tone
}) {
  return (
    <div className="kpi-card" style={{ borderLeftColor: TONE_BORDER[tone] }}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value" style={{ color: TONE_VALUE_COLOR[tone] }}>{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  )
}

export function StatusBadge({ label, tone = 'neutral' }: { label: string; tone?: Tone }) {
  const cls = tone === 'accent' ? 'badge-info' : `badge-${tone}`
  return <span className={`badge ${cls}`}>{label}</span>
}

export function AlertBanner({
  tone = 'info',
  title,
  children,
  action,
}: {
  tone?: 'info' | 'warn' | 'err' | 'ok'
  title?: string
  children: ReactNode
  action?: ReactNode
}) {
  const styles: Record<'info' | 'warn' | 'err' | 'ok', { borderColor: string; background: string; color: string }> = {
    info: { borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' },
    warn: { borderColor: 'rgba(245,158,11,0.45)', background: 'var(--amber-bg)', color: '#fde68a' },
    err: { borderColor: 'rgba(239,68,68,0.45)', background: 'var(--rose-bg)', color: '#fca5a5' },
    ok: { borderColor: 'rgba(16,185,129,0.45)', background: 'var(--emerald-bg)', color: '#6ee7b7' },
  }
  return (
    <div className="card" style={{ ...styles[tone], marginBottom: 14, padding: '10px 14px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          {title && <div style={{ fontWeight: 700, marginBottom: 2 }}>{title}</div>}
          <div style={{ fontSize: 12 }}>{children}</div>
        </div>
        {action}
      </div>
    </div>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div style={{ padding: '32px 16px', textAlign: 'center', color: 'var(--dim)' }}>
      {icon && <div style={{ marginBottom: 8 }}>{icon}</div>}
      <div style={{ fontWeight: 600, color: 'var(--muted)', fontSize: 13 }}>{title}</div>
      {description && <div style={{ fontSize: 11.5, marginTop: 4, maxWidth: 420, marginInline: 'auto' }}>{description}</div>}
      {action && <div style={{ marginTop: 12 }}>{action}</div>}
    </div>
  )
}

export function ModalDialog({
  title,
  onClose,
  maxWidth = 600,
  children,
}: {
  title: string
  onClose: () => void
  maxWidth?: number
  children: ReactNode
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-box" style={{ maxWidth }} onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <h3 className="card-title" style={{ fontSize: 15 }}>{title}</h3>
          <button className="btn btn-sm" onClick={onClose} aria-label="Close modal">
            <X size={13} />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function PaginationBar({
  page,
  totalPages,
  total,
  onPageChange,
}: {
  page: number
  totalPages: number
  total: number
  onPageChange: (next: number) => void
}) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, fontSize: 11.5, color: 'var(--muted)' }}>
      <span className="mono">Page {page} of {Math.max(1, totalPages)} • {total} record(s)</span>
      <div style={{ display: 'flex', gap: 6 }}>
        <button className="btn btn-sm" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
          <ChevronLeft size={12} /> Prev
        </button>
        <button className="btn btn-sm" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>
          Next <ChevronRight size={12} />
        </button>
      </div>
    </div>
  )
}
