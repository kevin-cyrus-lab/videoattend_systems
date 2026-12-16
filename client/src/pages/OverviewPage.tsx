import { Activity, AlertTriangle, ArrowDownRight, ArrowUpRight, Camera, Cpu, Users } from 'lucide-react'
import { API_BASE, formatCampusTime } from '../api'
import { TimelineChart } from '../components/SvgCharts'
import type { OverviewResponse } from '../types'

type Props = {
  overview: OverviewResponse | null
  ticket: string
  timezone: string
  onNavigate: (page: string) => void
}

export default function OverviewPage({ overview, ticket, timezone, onNavigate }: Props) {
  if (!overview) {
    return <div className="panel">Loading live overview telemetry...</div>
  }

  const { activeSession, displaySession, summary, recentEvents, timeline, cameras, ai } = overview
  const entryCam = cameras?.find((c) => c.role === 'entry')
  const exitCam = cameras?.find((c) => c.role === 'exit')
  const shownSession = activeSession || displaySession

  return (
    <div>
      {!activeSession && (
        <div className="panel" style={{ borderColor: '#fcd34d', background: '#fffbeb' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ color: '#b45309' }}>No Active Attendance Session</strong>
              <div style={{ color: '#78350f', fontSize: 12 }}>
                Camera detections will not be recorded to an arbitrary session until an operator starts a session.
              </div>
            </div>
            <button className="btn btn-primary" onClick={() => onNavigate('Sessions')}>
              Manage Sessions
            </button>
          </div>
        </div>
      )}

      {/* 6 KPI Summary Cards */}
      <div className="kpi-grid">
        <div className="kpi-card" style={{ borderTopColor: '#4f46e5' }}>
          <div className="kpi-label">Registered Students</div>
          <div className="kpi-value" style={{ color: '#4f46e5' }}>{summary.totalRegistered}</div>
          <div className="kpi-sub">{ai?.loaded_students ?? 0} enrolled in AI gallery</div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#059669' }}>
          <div className="kpi-label">Currently Inside</div>
          <div className="kpi-value" style={{ color: '#059669' }}>{summary.registeredInside}</div>
          <div className="kpi-sub">
            Est. total w/ unknown: {summary.currentlyInsideTotalEstimate} (est.)
          </div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#0891b2' }}>
          <div className="kpi-label">Total Entries</div>
          <div className="kpi-value" style={{ color: '#0891b2' }}>{summary.totalEntries}</div>
          <div className="kpi-sub">{summary.attendedStudents} unique students entered</div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#d97706' }}>
          <div className="kpi-label">Total Exits</div>
          <div className="kpi-value" style={{ color: '#d97706' }}>{summary.totalExits}</div>
          <div className="kpi-sub">{summary.exitedCount} currently exited</div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#e11d48' }}>
          <div className="kpi-label">Unknown People</div>
          <div className="kpi-value" style={{ color: summary.unknownUniqueTracks > 0 ? '#e11d48' : 'var(--dim)' }}>
            {summary.unknownUniqueTracks}
          </div>
          <div className="kpi-sub">
            {summary.unknownUniqueTracks} Unregistered People Detected ({summary.unreviewedUnknowns} unreviewed)
          </div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#7c3aed' }}>
          <div className="kpi-label">Attendance %</div>
          <div className="kpi-value" style={{ color: '#7c3aed' }}>{summary.attendancePct}%</div>
          <div className="kpi-sub">
            {shownSession ? `${shownSession.subject || 'Session'} · P${shownSession.period} (${shownSession.status})` : 'Idle'}
          </div>
        </div>
      </div>

      {/* Dual Camera Live Preview Strip */}
      <div className="grid-2">
        {[entryCam, exitCam].map((cam) => {
          if (!cam) return null
          const live = cam.live
          const isStreaming = live?.status === 'connected' || live?.status === 'test_mode'
          const isEntry = cam.role === 'entry'
          return (
            <div className="panel" key={cam.role}>
              <div className="panel-header">
                <div className="panel-title">
                  <Camera size={15} />
                  <span>{cam.name}</span>
                  <span className={`badge ${isEntry ? 'badge-ok' : 'badge-warn'}`}>
                    {isEntry ? 'ENTRY · IN' : 'EXIT · OUT'}
                  </span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>{cam.ip_address}</span>
                </div>
                <span className={`badge ${isStreaming ? 'badge-ok' : live?.status === 'reconnecting' ? 'badge-warn' : 'badge-err'}`}>
                  {live?.status || 'disconnected'}
                </span>
              </div>

              <div className="video-stage">
                {isStreaming && ticket ? (
                  <img src={`${API_BASE}/cameras/${cam.role}/stream?ticket=${encodeURIComponent(ticket)}`} alt={cam.name} />
                ) : (
                  <div style={{ textAlign: 'center', padding: 18, color: '#94a3b8' }}>
                    <div style={{ fontWeight: 600, color: '#f8fafc', marginBottom: 4 }}>
                      {live?.status === 'ai_offline' ? 'AI Processing Server Offline' : 'Stream Not Connected'}
                    </div>
                    <div style={{ fontSize: 11 }}>
                      {live?.last_error || 'Open Live Cameras to connect or run TCP/RTSP diagnostics.'}
                    </div>
                    <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => onNavigate('Live Cameras')}>
                      Open Live Cameras
                    </button>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10, fontSize: 11.5, color: 'var(--muted)', flexWrap: 'wrap', gap: 8 }}>
                <span>FPS: <strong style={{ color: 'var(--text)' }}>{live?.fps ?? 0}</strong> (AI {live?.processing_fps ?? 0})</span>
                <span>Faces: <strong style={{ color: 'var(--text)' }}>{live?.faces_detected ?? 0}</strong></span>
                <span>Last Frame: <strong className="mono">{formatCampusTime(live?.last_frame_at, timezone)}</strong></span>
              </div>
            </div>
          )
        })}
      </div>

      {/* Live Event Feed + Occupancy Timeline */}
      <div className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title"><Activity size={15} /> Live Entry &amp; Exit Event Feed</h3>
            <span className="badge badge-neutral">UTC → {timezone}</span>
          </div>
          {recentEvents.length === 0 ? (
            <div style={{ padding: '24px 0', textAlign: 'center', color: 'var(--dim)' }}>
              No confirmed events recorded yet in this session.
            </div>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 300, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Direction</th>
                    <th>Identity</th>
                    <th>Confidence</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recentEvents.map((ev, idx) => (
                    <tr key={`${ev.is_unknown}-${ev.id}-${idx}`}>
                      <td className="mono" style={{ fontSize: 11 }}>{formatCampusTime(ev.occurred_at, timezone)}</td>
                      <td>
                        <span className={`badge ${ev.camera_role === 'entry' ? 'badge-ok' : 'badge-warn'}`}>
                          {ev.camera_role === 'entry' ? <ArrowDownRight size={11} /> : <ArrowUpRight size={11} />}
                          {ev.camera_role.toUpperCase()}
                        </span>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, color: ev.is_unknown ? '#be123c' : 'var(--text)' }}>
                          {ev.is_unknown ? 'Unregistered Person' : ev.name}
                        </div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>
                          {ev.reg_no || ev.track_id || '—'}
                        </div>
                      </td>
                      <td className="mono">{ev.confidence ? `${Number(ev.confidence).toFixed(1)}%` : '—'}</td>
                      <td>
                        {ev.is_unknown ? (
                          <span className="badge badge-err"><AlertTriangle size={11} /> Unknown</span>
                        ) : (
                          <span className={`badge ${ev.event_status === 'needs_review' ? 'badge-warn' : 'badge-ok'}`}>
                            {ev.event_status}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title"><Users size={15} /> Occupancy &amp; Activity Timeline</h3>
            <div style={{ display: 'flex', gap: 10, fontSize: 11, fontWeight: 600 }}>
              <span style={{ color: '#059669' }}>■ Entries</span>
              <span style={{ color: '#d97706' }}>■ Exits</span>
            </div>
          </div>
          <TimelineChart data={timeline || []} />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
            <div className="stat-tile">
              <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>REGISTERED INSIDE</div>
              <div style={{ fontSize: 17, fontWeight: 800, color: '#059669' }}>{summary.registeredInside}</div>
            </div>
            <div className="stat-tile">
              <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>EST. UNKNOWN INSIDE</div>
              <div style={{ fontSize: 17, fontWeight: 800, color: '#e11d48' }}>{summary.unknownInsideEstimate}</div>
            </div>
            <div className="stat-tile">
              <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>NEEDS REVIEW</div>
              <div style={{ fontSize: 17, fontWeight: 800, color: '#d97706' }}>{summary.uncertainCount}</div>
            </div>
          </div>
        </div>
      </div>

      {/* System Health Strip */}
      <div className="panel">
        <div className="panel-header" style={{ marginBottom: 8 }}>
          <h3 className="panel-title"><Cpu size={15} /> System &amp; Pipeline Telemetry</h3>
          <button className="btn btn-sm" onClick={() => onNavigate('System Health')}>View Diagnostics</button>
        </div>
        <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 12, color: 'var(--muted)' }}>
          <span>
            AI Engine: <strong style={{ color: ai?.online ? '#059669' : '#e11d48' }}>{ai?.online ? 'Online' : 'Offline'}</strong>
          </span>
          <span>
            Templates Loaded: <strong style={{ color: 'var(--text)' }}>{ai?.loaded_templates ?? 0}</strong>
          </span>
          <span>
            Entry Latency: <strong className="mono">{entryCam?.live?.latency_ms ?? 0} ms</strong>
          </span>
          <span>
            Exit Latency: <strong className="mono">{exitCam?.live?.latency_ms ?? 0} ms</strong>
          </span>
          <span>
            AI Memory (RSS): <strong className="mono">{ai?.process?.rss_mb ?? '—'} MB</strong>
          </span>
          <span>
            Liveness: <strong style={{ color: '#b45309' }}>Experimental Heuristic Only</strong>
          </span>
        </div>
      </div>
    </div>
  )
}
