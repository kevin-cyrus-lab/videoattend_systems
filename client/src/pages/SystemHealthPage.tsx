import { useCallback, useEffect, useState } from 'react'
import { Cpu, Database, HardDrive, Layers, RefreshCw, ShieldAlert } from 'lucide-react'
import { apiFetch, formatCampusDateTime } from '../api'
import type { InfrastructureResponse, SystemHealthResponse } from '../types'

type Props = {
  token: string
  timezone: string
}

export default function SystemHealthPage({ token, timezone }: Props) {
  const [health, setHealth] = useState<SystemHealthResponse | null>(null)
  const [infra, setInfra] = useState<InfrastructureResponse | null>(null)
  const [showYaml, setShowYaml] = useState(false)

  const load = useCallback(async () => {
    try {
      const [h, inf] = await Promise.all([
        apiFetch<SystemHealthResponse>('/health', token),
        apiFetch<InfrastructureResponse>('/infrastructure', token),
      ])
      setHealth(h)
      setInfra(inf)
    } catch {
      // ignore
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  if (!health) return <div className="panel">Loading system health telemetry…</div>

  const ai = health.ai
  const db = health.database
  const be = health.backend

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">System Health &amp; Video Infrastructure Diagnostics</h2>
          <p className="page-sub">
            Live telemetry across Node.js API, SQLite WAL database, Python AI inference workers, media relay stack, and audit logs.
          </p>
        </div>
        <button className="btn btn-sm" onClick={() => { void load() }}><RefreshCw size={12} /> Refresh</button>
      </div>

      <div className="kpi-grid">
        <div className="kpi-card" style={{ borderLeftColor: 'var(--emerald)' }}>
          <div className="kpi-label">Node.js Backend</div>
          <div className="kpi-value" style={{ fontSize: 20, color: '#34d399' }}>Online</div>
          <div className="kpi-sub mono">{be.node_version} · RSS {be.rss_mb} MB · Up {be.uptime_s}s</div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: 'var(--emerald)' }}>
          <div className="kpi-label">SQLite Database (WAL)</div>
          <div className="kpi-value" style={{ fontSize: 20, color: '#34d399' }}>Healthy</div>
          <div className="kpi-sub mono">{db.students} students · {db.biometricTemplates} templates · {db.attendanceEvents} events</div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: ai.ok ? 'var(--emerald)' : 'var(--rose)' }}>
          <div className="kpi-label">Python AI Engine</div>
          <div className="kpi-value" style={{ fontSize: 20, color: ai.ok ? '#34d399' : '#f87171' }}>
            {ai.ok ? 'Online' : 'Offline'}
          </div>
          <div className="kpi-sub mono">
            {ai.ok ? `OpenCV ${ai.process?.opencv_version} · RSS ${ai.process?.rss_mb} MB` : ai.error}
          </div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: '#38bdf8' }}>
          <div className="kpi-label">Evidence Storage</div>
          <div className="kpi-value" style={{ fontSize: 20 }}>{infra?.storage?.media_mb ?? 0} MB</div>
          <div className="kpi-sub mono">
            {infra?.storage?.recordings_count ?? 0} CCTV clips · {infra?.storage?.staff_videos_count ?? 0} staff clips
          </div>
        </div>
      </div>

      <div className="panel" style={{ borderColor: 'rgba(245,158,11,0.42)', background: 'var(--amber-bg)' }}>
        <div className="panel-title" style={{ marginBottom: 6, color: '#fbbf24' }}>
          <ShieldAlert size={15} color="#fbbf24" /> Anti-Spoofing &amp; Liveness Scope
        </div>
        <div style={{ fontSize: 12, color: '#e2e8f0' }}>
          {health.liveness?.note} Observations flagged <span className="mono">suspicious_static_review</span> enqueue human review cases and are never automatically rejected.
        </div>
      </div>

      {/* Evaluated Open-Source CCTV & Tracking Stack */}
      {infra?.infrastructure && (
        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title"><Layers size={15} color="#3b82f6" /> CCTV Video &amp; Tracking Infrastructure Evaluation</h3>
            {infra.infrastructure.mediamtx_sample_yml && (
              <button className="btn btn-sm" onClick={() => setShowYaml((v) => !v)}>
                <HardDrive size={12} /> {showYaml ? 'Hide MediaMTX Config' : 'View Generated mediamtx.yml'}
              </button>
            )}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Component</th>
                  <th>License</th>
                  <th>Runtime Status</th>
                  <th>Recommended Role &amp; Compatibility Notes</th>
                </tr>
              </thead>
              <tbody>
                {infra.infrastructure.components.map((c) => (
                  <tr key={c.id}>
                    <td><strong>{c.name}</strong></td>
                    <td className="mono" style={{ fontSize: 11 }}>{c.license}</td>
                    <td>
                      <span className={`badge ${c.running ? 'badge-ok' : c.installed_binary ? 'badge-warn' : 'badge-neutral'}`}>
                        {c.running ? 'Active' : c.installed_binary ? 'Installed (Standby)' : 'Optional / Not Installed'}
                      </span>
                    </td>
                    <td style={{ fontSize: 11, color: 'var(--muted)' }}>
                      <div><strong style={{ color: 'var(--text)' }}>{c.recommended_role}</strong></div>
                      <div>{c.hardware_notes}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {showYaml && infra.infrastructure.mediamtx_sample_yml && (
            <pre className="mono" style={{ marginTop: 12, padding: 12, background: '#05070a', borderRadius: 5, fontSize: 11, overflowX: 'auto' }}>
              {infra.infrastructure.mediamtx_sample_yml}
            </pre>
          )}
        </div>
      )}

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
