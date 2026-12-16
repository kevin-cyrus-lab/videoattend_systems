import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Camera,
  ClipboardCheck,
  Cpu,
  Video,
} from 'lucide-react'
import { formatCampusTime, mediaStreamUrl } from '../api'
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
    return <div className="panel">Loading operations telemetry…</div>
  }

  const { activeSession, displaySession, summary, recentEvents, timeline, cameras, campusStats, ai } = overview
  const shownSession = activeSession || displaySession
  const matrixCameras = (cameras || []).slice(0, 4)

  return (
    <div>
      {!activeSession && (
        <div className="panel" style={{ borderColor: 'rgba(245,158,11,0.42)', background: 'var(--amber-bg)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ color: '#fbbf24' }}>No Active Attendance Session</strong>
              <div style={{ color: '#cbd5e1', fontSize: 12 }}>
                Camera detections remain paused from recording attendance until an authorized operator starts a session.
              </div>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => onNavigate('Sessions')}>
              Manage Sessions
            </button>
          </div>
        </div>
      )}

      {/* Operations KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card" style={{ borderLeftColor: 'var(--accent-bright)' }}>
          <div className="kpi-label">Registered Cameras</div>
          <div className="kpi-value">{campusStats?.onlineCameras ?? 0} / {campusStats?.totalCameras ?? cameras.length}</div>
          <div className="kpi-sub">Online across {campusStats?.buildingsCount ?? 2} building(s)</div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: 'var(--emerald)' }}>
          <div className="kpi-label">Currently Inside</div>
          <div className="kpi-value" style={{ color: '#34d399' }}>{summary.registeredInside}</div>
          <div className="kpi-sub">
            {summary.totalRegistered} registered · Est. total w/ unknown: {summary.currentlyInsideTotalEstimate}
          </div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: '#38bdf8' }}>
          <div className="kpi-label">Entries / Exits</div>
          <div className="kpi-value">{summary.totalEntries} <span style={{ fontSize: 15, color: 'var(--muted)' }}>/ {summary.totalExits}</span></div>
          <div className="kpi-sub">{summary.attendedStudents} unique attendees ({summary.attendancePct}%)</div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: 'var(--amber)' }}>
          <div className="kpi-label">Pending Review Cases</div>
          <div className="kpi-value" style={{ color: (campusStats?.openReviewCases || 0) > 0 ? '#fbbf24' : 'var(--text)' }}>
            {campusStats?.openReviewCases ?? 0}
          </div>
          <div className="kpi-sub">{campusStats?.staffSubmissionsToday ?? 0} staff verification clip(s) today</div>
        </div>
        <div className="kpi-card" style={{ borderLeftColor: 'var(--rose)' }}>
          <div className="kpi-label">Unregistered Tracks</div>
          <div className="kpi-value" style={{ color: summary.unknownUniqueTracks > 0 ? '#f87171' : 'var(--text)' }}>
            {summary.unknownUniqueTracks}
          </div>
          <div className="kpi-sub">{summary.unreviewedUnknowns} unreviewed · {campusStats?.activeRecordings ?? 0} saved clips</div>
        </div>
      </div>

      {/* Main Split: 2x2 Camera Wall + Chronological Timeline Feed */}
      <div className="grid-2" style={{ gridTemplateColumns: 'minmax(0, 1.35fr) minmax(0, 1fr)', alignItems: 'start', marginBottom: 14 }}>
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Camera size={15} color="#3b82f6" /> Live Campus Camera Matrix</h3>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn btn-sm" onClick={() => onNavigate('Live Cameras')}>Open VMS Wall</button>
              <button className="btn btn-sm" onClick={() => onNavigate('Camera Management')}>Configure</button>
            </div>
          </div>

          <div className="vms-grid vms-grid-2x2">
            {matrixCameras.map((cam) => {
              const uid = cam.camera_uid || cam.role
              const live = cam.live
              const isStreaming = live?.status === 'connected' || live?.status === 'test_mode'
              const isEntry = cam.role === 'entry'
              return (
                <div key={uid} className={`vms-tile ${isStreaming ? 'status-connected' : live?.status === 'reconnecting' ? 'status-reconnecting' : 'status-error'}`}>
                  <div className="vms-tile-bar">
                    <span style={{ fontWeight: 600 }}>{cam.name}</span>
                    <span className={`badge ${isEntry ? 'badge-ok' : cam.role === 'exit' ? 'badge-warn' : 'badge-info'}`}>
                      {cam.role.toUpperCase()}
                    </span>
                  </div>
                  <div className="video-stage" style={{ border: 'none', borderRadius: 0 }}>
                    {isStreaming && ticket ? (
                      <img src={mediaStreamUrl(uid, ticket, 540)} alt={`${cam.name} preview`} />
                    ) : (
                      <div style={{ textAlign: 'center', padding: 12 }}>
                        <Camera size={22} color="#475569" />
                        <div style={{ fontSize: 11, fontWeight: 600, marginTop: 4 }}>{live?.status || 'offline'}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{cam.ip_address}:{cam.port}</div>
                      </div>
                    )}
                  </div>
                  <div style={{ padding: '5px 8px', background: 'var(--surface)', display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)' }}>
                    <span className="mono">{live?.fps || 0} FPS • {live?.resolution || '—'}</span>
                    <span className="mono">{live?.faces_detected || 0} faces</span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Activity size={15} color="#10b981" /> Real-Time Detection Timeline</h3>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn btn-sm" onClick={() => onNavigate('Events')}>All Events</button>
              <button className="btn btn-sm" onClick={() => onNavigate('Review Queue')}>Investigate</button>
            </div>
          </div>
          {recentEvents.length === 0 ? (
            <div style={{ padding: 34, textAlign: 'center', color: 'var(--dim)', fontSize: 12 }}>
              {shownSession
                ? `No detections logged yet for session #${shownSession.id}.`
                : 'No session data available yet.'}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7, maxHeight: 370, overflowY: 'auto' }}>
              {recentEvents.slice(0, 14).map((ev, idx) => {
                const isExit = ev.camera_role === 'exit'
                const isUnknown = Boolean(ev.is_unknown)
                return (
                  <div className="feed-item" key={`${ev.id}-${idx}`}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                      <div
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 5,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: isUnknown ? 'var(--rose-bg)' : isExit ? 'var(--amber-bg)' : 'var(--emerald-bg)',
                          color: isUnknown ? '#f87171' : isExit ? '#fbbf24' : '#34d399',
                        }}
                      >
                        {isUnknown ? <AlertTriangle size={14} /> : isExit ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
                      </div>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 12 }}>
                          {isUnknown ? 'Unregistered Person Detected' : ev.name}
                        </div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>
                          {ev.camera_role.toUpperCase()} • Track {ev.track_id || '—'} • {Math.round(ev.confidence || 0)}%
                        </div>
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <span className={`badge ${ev.event_status === 'needs_review' ? 'badge-warn' : isUnknown ? 'badge-err' : 'badge-ok'}`}>
                        {ev.event_status}
                      </span>
                      <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 2 }}>
                        {formatCampusTime(ev.occurred_at, timezone)}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Operations Row: Activity Timeline + Quick Workspace Links + AI Status */}
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Session Entry / Exit Activity</h3>
            <span className="badge badge-neutral">Timezone: {timezone}</span>
          </div>
          <TimelineChart data={timeline} height={195} />
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Cpu size={14} color="#3b82f6" /> Infrastructure &amp; Verification Quick Actions</h3>
          </div>
          <div className="grid-2" style={{ gap: 10 }}>
            <div className="stat-tile">
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>Python AI Service</div>
              <strong style={{ color: ai?.online ? '#34d399' : '#f87171' }}>{ai?.online ? 'Connected' : 'Offline'}</strong>
              <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 3 }}>
                OpenCV {ai?.process?.opencv_version || '—'} · RSS {ai?.process?.rss_mb ?? '—'} MB
              </div>
            </div>
            <div className="stat-tile">
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>Face Templates Active</div>
              <strong className="mono">{ai?.loaded_templates ?? 0} embeddings ({ai?.loaded_students ?? 0} students)</strong>
              <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 3 }}>YuNet + SFace + 2-Stage Track</div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <button className="btn btn-sm btn-primary" onClick={() => onNavigate('Review Queue')}>
              <ClipboardCheck size={12} /> Open Investigation Workspace
            </button>
            <button className="btn btn-sm" onClick={() => onNavigate('Staff Verification')}>
              <Video size={12} /> Staff Video Verifications
            </button>
            <button className="btn btn-sm" onClick={() => onNavigate('Campus Map')}>
              Campus Topology Map
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
