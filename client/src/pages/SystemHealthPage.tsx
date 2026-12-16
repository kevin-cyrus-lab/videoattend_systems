import { useCallback, useEffect, useState } from 'react'
import { Cpu, Database, RefreshCw, ShieldAlert } from 'lucide-react'
import { apiFetch, formatCampusDateTime } from '../api'
import type { SystemHealthResponse } from '../types'

type Props = {
  token: string
  timezone: string
}

export default function SystemHealthPage({ token, timezone }: Props) {
  const [health, setHealth] = useState<SystemHealthResponse | null>(null)

  const load = useCallback(async () => {
    try {
      const h = await apiFetch<SystemHealthResponse>('/health', token)
      setHealth(h)
    } catch {
      // ignore
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  if (!health) return <div className="panel">Loading system health...</div>

  const ai = health.ai
  const db = health.database
  const be = health.backend

  return (
    <div>
      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title">System Health &amp; Service Diagnostics</h3>
          <button className="btn btn-sm" onClick={() => { void load() }}><RefreshCw size={12} /> Refresh</button>
        </div>

        <div className="kpi-grid" style={{ marginBottom: 0 }}>
          <div className="kpi-card" style={{ borderTopColor: '#059669' }}>
            <div className="kpi-label">Node.js Backend</div>
            <div className="kpi-value" style={{ fontSize: 20, color: '#059669' }}>Online</div>
            <div className="kpi-sub mono">{be.node_version} · RSS {be.rss_mb} MB · Up {be.uptime_s}s</div>
          </div>
          <div className="kpi-card" style={{ borderTopColor: '#059669' }}>
            <div className="kpi-label">SQLite Database (WAL)</div>
            <div className="kpi-value" style={{ fontSize: 20, color: '#059669' }}>Healthy</div>
            <div className="kpi-sub mono">{db.students} students · {db.biometricTemplates} templates · {db.attendanceEvents} events</div>
          </div>
          <div className="kpi-card" style={{ borderTopColor: ai.ok ? '#059669' : '#e11d48' }}>
            <div className="kpi-label">Python AI Engine</div>
            <div className="kpi-value" style={{ fontSize: 20, color: ai.ok ? '#059669' : '#e11d48' }}>
              {ai.ok ? 'Online' : 'Offline'}
            </div>
            <div className="kpi-sub mono">
              {ai.ok ? `OpenCV ${ai.process?.opencv_version} · RSS ${ai.process?.rss_mb} MB` : ai.error}
            </div>
          </div>
          <div className="kpi-card" style={{ borderTopColor: '#d97706' }}>
            <div className="kpi-label">Anti-Spoofing / Liveness</div>
            <div className="kpi-value" style={{ fontSize: 18, color: '#b45309' }}>Experimental</div>
            <div className="kpi-sub">Static motion flag only; no PAD model</div>
          </div>
        </div>
      </div>

      <div className="panel" style={{ borderColor: '#fcd34d', background: '#fffbeb' }}>
        <div className="panel-title" style={{ marginBottom: 6 }}>
          <ShieldAlert size={15} color="#b45309" /> Liveness &amp; Anti-Spoofing Architecture Status
        </div>
        <div style={{ fontSize: 12, color: '#78350f' }}>
          {health.liveness?.note} Observations flagged <span className="mono">suspicious_static_review</span> require human review and are never auto-rejected as spoofing without verification.
        </div>
      </div>

      <div className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title"><Cpu size={14} /> Recent System Logs</h3>
          </div>
          <div className="table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
            <table>
              <thead><tr><th>Time</th><th>Level</th><th>Component</th><th>Message</th></tr></thead>
              <tbody>
                {(health.logs || []).map((l) => (
                  <tr key={l.id}>
                    <td className="mono" style={{ fontSize: 10 }}>{formatCampusDateTime(l.created_at, timezone)}</td>
                    <td><span className={`badge ${l.level === 'error' ? 'badge-err' : l.level === 'warn' ? 'badge-warn' : 'badge-neutral'}`}>{l.level}</span></td>
                    <td className="mono">{l.component}</td>
                    <td>{l.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title"><Database size={14} /> Security &amp; Audit Trail</h3>
          </div>
          <div className="table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
            <table>
              <thead><tr><th>Time</th><th>Actor</th><th>Action</th></tr></thead>
              <tbody>
                {(health.audit || []).map((a) => (
                  <tr key={a.id}>
                    <td className="mono" style={{ fontSize: 10 }}>{formatCampusDateTime(a.at, timezone)}</td>
                    <td><strong>{a.who}</strong></td>
                    <td>{a.action}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
