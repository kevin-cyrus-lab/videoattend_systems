import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Camera,
  ClipboardCheck,
  RotateCcw,
  ShieldCheck,
  Video,
} from 'lucide-react'
import { apiFetch, formatCampusDateTime, formatCampusTime, mediaStreamUrl } from '../api'
import ResetOperationalModal from '../components/ResetOperationalModal'
import { TimelineChart } from '../components/SvgCharts'
import { AlertBanner, EmptyState, PageHeader, StatCard, StatusBadge } from '../components/ui'
import type { OverviewResponse, ReviewCaseItem, StaffVerificationItem } from '../types'

type Props = {
  token: string
  isAdmin: boolean
  overview: OverviewResponse | null
  ticket: string
  timezone: string
  onNavigate: (page: string) => void
  onRefresh: () => void
}

export default function OverviewPage({ token, isAdmin, overview, ticket, timezone, onNavigate, onRefresh }: Props) {
  const [buildingFilter, setBuildingFilter] = useState<string>('all')
  const [deptFilter, setDeptFilter] = useState<string>('all')
  const [openReviews, setOpenReviews] = useState<ReviewCaseItem[]>([])
  const [staffClips, setStaffClips] = useState<StaffVerificationItem[]>([])
  const [showResetModal, setShowResetModal] = useState(false)
  const [resetMsg, setResetMsg] = useState('')

  const loadAuxSections = useCallback(async () => {
    try {
      const [revRes, svRes] = await Promise.all([
        apiFetch<{ cases: ReviewCaseItem[] }>('/review-cases?status=open', token),
        apiFetch<{ verifications: StaffVerificationItem[] }>('/staff/verifications', token),
      ])
      setOpenReviews((revRes.cases || []).slice(0, 6))
      setStaffClips((svRes.verifications || []).slice(0, 5))
    } catch {
      // Non-fatal for overview
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void loadAuxSections() }, 0)
    return () => clearTimeout(t)
  }, [loadAuxSections, overview?.serverTimeUtc])

  const buildings = useMemo(() => {
    const set = new Set<string>()
    for (const c of overview?.cameras || []) {
      if (c.building_name) set.add(c.building_name)
    }
    return Array.from(set)
  }, [overview?.cameras])

  const filteredCameras = useMemo(() => {
    return (overview?.cameras || []).filter((c) => {
      if (buildingFilter !== 'all' && c.building_name !== buildingFilter) return false
      return true
    })
  }, [overview?.cameras, buildingFilter])

  const filteredEvents = useMemo(() => {
    return (overview?.recentEvents || []).filter((ev) => {
      if (deptFilter !== 'all' && ev.reg_no && !ev.reg_no.includes(deptFilter)) return false
      return true
    })
  }, [overview?.recentEvents, deptFilter])

  if (!overview) {
    return <div className="card">Loading operations telemetry…</div>
  }

  const { activeSession, displaySession, concurrentSessions = [], summary, timeline, campusStats, ai } = overview
  const shownSession = activeSession || displaySession
  const matrixCameras = filteredCameras.slice(0, 4)

  return (
    <div>
      <PageHeader
        breadcrumb="Operations"
        title="Campus Operations Overview"
        subtitle={shownSession ? `Active / Latest Session: ${shownSession.subject || shownSession.session_name} (Period ${shownSession.period} · ${shownSession.status})` : 'Monitor live cameras, doorway detections, verification evidence, and attendance trends.'}
        actions={
          <>
            <select value={buildingFilter} onChange={(e) => setBuildingFilter(e.target.value)} style={{ width: 170 }}>
              <option value="all">All Buildings</option>
              {buildings.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
            <select value={deptFilter} onChange={(e) => setDeptFilter(e.target.value)} style={{ width: 140 }}>
              <option value="all">All Departments</option>
              <option value="CSE">CSE</option>
            </select>
            {isAdmin && (
              <button className="btn btn-sm btn-danger" onClick={() => setShowResetModal(true)}>
                <RotateCcw size={12} /> Reset Attendance Data
              </button>
            )}
          </>
        }
      />

      {resetMsg && <AlertBanner tone="ok">{resetMsg}</AlertBanner>}

      {!activeSession && (
        <AlertBanner
          tone="warn"
          title="No Active Attendance Session"
          action={<button className="btn btn-primary btn-sm" onClick={() => onNavigate('Sessions')}>Manage Sessions</button>}
        >
          Camera feeds can stream preview video, but detections are paused from recording attendance until an authorized operator starts a session.
        </AlertBanner>
      )}

      {/* Top-Level Operational KPI Strip */}
      <div className="kpi-grid">
        <StatCard
          label="Total / Online Cameras"
          value={`${campusStats?.onlineCameras ?? 0} / ${campusStats?.totalCameras ?? overview.cameras.length}`}
          sub={`${campusStats?.offlineCameras ?? 0} offline · ${campusStats?.errorCameras ?? 0} faulted`}
          tone={(campusStats?.onlineCameras ?? 0) > 0 ? 'ok' : 'accent'}
        />
        <StatCard
          label="Active Sessions"
          value={campusStats?.activeSessionsCount ?? (activeSession ? 1 : 0)}
          sub={activeSession ? `${activeSession.class} · P${activeSession.period}` : 'Idle'}
          tone={activeSession ? 'ok' : 'neutral'}
        />
        <StatCard
          label="Students Marked Present"
          value={summary.attendedStudents}
          sub={`${summary.registeredInside} currently inside · ${summary.attendancePct}% of ${summary.totalRegistered}`}
          tone="ok"
        />
        <StatCard
          label="Pending Reviews & Spoof"
          value={campusStats?.openReviewCases ?? openReviews.length}
          sub={`${summary.unknownUniqueTracks} unknown · ${campusStats?.spoofAlertsOpen ?? 0} spoof alert(s)`}
          tone={(campusStats?.openReviewCases ?? openReviews.length) > 0 ? 'warn' : 'neutral'}
        />
        <StatCard
          label="Occlusion & Staff Sync"
          value={`${campusStats?.multiSampleStudents ?? 0} multi-pose`}
          sub={`${campusStats?.staffSubmissionsToday ?? staffClips.length} staff clip(s) · ${campusStats?.activeRecordings ?? 0} CCTV`}
          tone="accent"
        />
      </div>

      {/* PHASE II PARALLEL DUAL-CLASSROOM LIVE OPERATIONS BOARD */}
      {concurrentSessions.length > 0 && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-header">
            <div>
              <h3 className="card-title"><Activity size={15} color="#10b981" /> Parallel Classroom Live Monitor ({concurrentSessions.length} Active Room{concurrentSessions.length > 1 ? 's' : ''})</h3>
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                Independent entry/exit telemetry, registered headcount, and unregistered detections separated per classroom.
              </div>
            </div>
            <button className="btn btn-sm" onClick={() => onNavigate('Sessions')}>Manage Parallel Sessions</button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: concurrentSessions.length >= 2 ? 'repeat(auto-fit, minmax(420px, 1fr))' : '1fr', gap: 12 }}>
            {concurrentSessions.map((clsState, cIdx) => {
              const s = clsState.session
              const sum = clsState.summary
              return (
                <div key={s.id} style={{ background: 'var(--surface-2)', border: '1px solid var(--border-strong)', borderRadius: 8, padding: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                        Classroom {cIdx + 1}: {s.class} {s.room_code ? `• ${s.room_code}` : ''}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {s.subject || s.session_name} • Period {s.period} {s.room_name ? `• ${s.room_name}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <StatusBadge label={`LIVE • ${sum.attendancePct}%`} tone="ok" />
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, marginBottom: 10 }}>
                    <div className="stat-tile">
                      <div style={{ fontSize: 9.5, color: 'var(--dim)', fontWeight: 700 }}>REGISTERED IN</div>
                      <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: '#34d399' }}>
                        {sum.registeredInside}<span style={{ fontSize: 11, color: 'var(--dim)' }}>/{sum.totalRegistered}</span>
                      </div>
                    </div>
                    <div className="stat-tile">
                      <div style={{ fontSize: 9.5, color: 'var(--dim)', fontWeight: 700 }}>UNREGISTERED</div>
                      <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: sum.unknownInsideEstimate > 0 ? '#f87171' : 'var(--text)' }}>
                        {sum.unknownInsideEstimate}
                      </div>
                    </div>
                    <div className="stat-tile">
                      <div style={{ fontSize: 9.5, color: 'var(--dim)', fontWeight: 700 }}>TOTAL INSIDE</div>
                      <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: '#60a5fa' }}>
                        {sum.currentlyInsideTotalEstimate}
                      </div>
                    </div>
                    <div className="stat-tile">
                      <div style={{ fontSize: 9.5, color: 'var(--dim)', fontWeight: 700 }}>IN / OUT</div>
                      <div className="mono" style={{ fontSize: 14, fontWeight: 700 }}>
                        {sum.totalEntries} / {sum.totalExits}
                      </div>
                    </div>
                  </div>

                  {clsState.cameras.length > 0 && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8, marginBottom: 8 }}>
                      {clsState.cameras.slice(0, 2).map((cam) => {
                        const uid = cam.camera_uid || cam.role
                        const live = cam.live
                        const ok = live?.status === 'connected' || live?.status === 'test_mode'
                        return (
                          <div key={uid} className={`vms-tile ${ok ? 'status-connected' : 'status-error'}`}>
                            <div className="vms-tile-bar">
                              <span style={{ fontSize: 11, fontWeight: 600 }}>{cam.name}</span>
                              <StatusBadge label={cam.role.toUpperCase()} tone={cam.role === 'entry' ? 'ok' : 'warn'} />
                            </div>
                            <div className="video-stage" style={{ minHeight: 110, border: 'none', borderRadius: 0 }}>
                              {ok && ticket ? (
                                <img src={mediaStreamUrl(uid, ticket, 480)} alt={cam.name} />
                              ) : (
                                <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', padding: 10 }}>
                                  {live?.status || 'offline'} • {cam.ip_address}
                                </div>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4, fontWeight: 600 }}>
                    Recent Classroom Events ({clsState.recentEvents.length})
                  </div>
                  {clsState.recentEvents.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--dim)', padding: '6px 8px', background: 'var(--surface)', borderRadius: 4 }}>
                      Awaiting doorway detections for {s.class}...
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 130, overflowY: 'auto' }}>
                      {clsState.recentEvents.slice(0, 6).map((ev, eIdx) => (
                        <div key={`${s.id}-${ev.id}-${eIdx}`} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, padding: '4px 8px', background: 'var(--surface)', borderRadius: 4, border: '1px solid var(--border)' }}>
                          <span>
                            <strong style={{ color: ev.is_unknown ? '#f87171' : 'var(--text)' }}>
                              {ev.is_unknown ? 'Unregistered Person' : ev.name}
                            </strong>
                            {' '}• {ev.camera_role.toUpperCase()} ({Math.round(ev.confidence || 0)}%)
                          </span>
                          <span className="mono" style={{ color: 'var(--dim)' }}>{formatCampusTime(ev.occurred_at, timezone)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* SECTION A (Live Camera Previews) & SECTION B (Recent AI Detection Events) */}
      <div className="grid-2" style={{ gridTemplateColumns: 'minmax(0, 1.3fr) minmax(0, 1fr)', alignItems: 'start', marginBottom: 14 }}>
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Camera size={15} color="#3b82f6" /> Live Camera Preview</h3>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn btn-sm" onClick={() => onNavigate('Live Cameras')}>Expand Matrix</button>
              <button className="btn btn-sm" onClick={() => onNavigate('Camera Management')}>Diagnostics</button>
            </div>
          </div>

          <div className="vms-grid vms-grid-2x2">
            {matrixCameras.map((cam) => {
              const uid = cam.camera_uid || cam.role
              const live = cam.live
              const isStreaming = live?.status === 'connected' || live?.status === 'test_mode'
              return (
                <div key={uid} className={`vms-tile ${isStreaming ? 'status-connected' : live?.status === 'reconnecting' ? 'status-reconnecting' : 'status-error'}`}>
                  <div className="vms-tile-bar">
                    <span style={{ fontWeight: 600 }}>{cam.name}</span>
                    <StatusBadge
                      label={cam.role.toUpperCase()}
                      tone={cam.role === 'entry' ? 'ok' : cam.role === 'exit' ? 'warn' : 'accent'}
                    />
                  </div>
                  <div className="video-stage" style={{ border: 'none', borderRadius: 0 }}>
                    {isStreaming && ticket ? (
                      <img src={mediaStreamUrl(uid, ticket, 540)} alt={`${cam.name} preview`} />
                    ) : (
                      <div style={{ textAlign: 'center', padding: 12 }}>
                        <Camera size={20} color="#475569" />
                        <div style={{ fontSize: 11, fontWeight: 600, marginTop: 4 }}>{live?.status || 'disconnected'}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{cam.ip_address}:{cam.port}</div>
                      </div>
                    )}
                  </div>
                  <div style={{ padding: '5px 8px', background: 'var(--surface)', display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--muted)' }}>
                    <span className="mono">{live?.fps || 0} FPS • {live?.resolution || '—'}</span>
                    <span className="mono">{live?.faces_detected || 0} face(s)</span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Activity size={15} color="#10b981" /> Recent AI Detection Events</h3>
            <button className="btn btn-sm" onClick={() => onNavigate('Events')}>Full Feed</button>
          </div>
          {filteredEvents.length === 0 ? (
            <EmptyState title="No detection events recorded yet" description="Confirmed doorway entries, exits, and unknown tracks appear here automatically during active sessions." />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 375, overflowY: 'auto' }}>
              {filteredEvents.slice(0, 12).map((ev, idx) => {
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
                          {ev.camera_role.toUpperCase()} • {ev.track_id || '—'} • {Math.round(ev.confidence || 0)}%
                        </div>
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <StatusBadge
                        label={ev.event_status}
                        tone={ev.event_status === 'needs_review' ? 'warn' : isUnknown ? 'err' : 'ok'}
                      />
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

      {/* SECTION C (Pending Attendance Reviews), SECTION D (Camera Health), SECTION E (Staff Verifications) */}
      <div className="grid-3" style={{ marginBottom: 14, alignItems: 'start' }}>
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><ClipboardCheck size={14} color="#f59e0b" /> Pending Attendance Reviews</h3>
            <button className="btn btn-sm" onClick={() => onNavigate('Review Queue')}>Investigate</button>
          </div>
          {openReviews.length === 0 ? (
            <EmptyState title="Review queue clear" description="Uncertain detections, doorway mismatches, and staff corroborations appear here for review." />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {openReviews.map((rc) => (
                <div key={rc.id} className="stat-tile" style={{ cursor: 'pointer' }} onClick={() => onNavigate('Review Queue')}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12 }}>{rc.student_name || rc.staff_name || 'Unidentified Observation'}</strong>
                    <StatusBadge label={rc.case_type.replace(/_/g, ' ')} tone={rc.severity === 'high' ? 'err' : 'warn'} />
                  </div>
                  <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 3 }}>
                    #{rc.id} • {rc.camera_name || 'Mobile Clip'} • {formatCampusTime(rc.created_at, timezone)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><ShieldCheck size={14} color="#10b981" /> Camera &amp; AI Health</h3>
            <button className="btn btn-sm" onClick={() => onNavigate('System Health')}>System Health</button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="stat-tile" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: 11, fontWeight: 600 }}>Python AI Engine (YuNet + SFace)</div>
                <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>
                  {ai?.online ? `OpenCV ${ai.process?.opencv_version || '—'} · RSS ${ai.process?.rss_mb ?? '—'} MB` : 'Service offline'}
                </div>
              </div>
              <StatusBadge label={ai?.online ? 'Online' : 'Offline'} tone={ai?.online ? 'ok' : 'err'} />
            </div>
            {filteredCameras.map((cam) => {
              const st = cam.live?.status || 'disconnected'
              return (
                <div key={cam.camera_uid || cam.role} className="stat-tile" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 11.5, fontWeight: 600 }}>{cam.name}</div>
                    <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 210 }}>
                      {cam.ip_address} • {cam.live?.latency_ms ?? 0}ms {cam.live?.last_error ? `• ${cam.live.last_error}` : ''}
                    </div>
                  </div>
                  <StatusBadge label={st} tone={st === 'connected' ? 'ok' : st === 'reconnecting' ? 'warn' : st === 'disconnected' ? 'neutral' : 'err'} />
                </div>
              )
            })}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Video size={14} color="#3b82f6" /> Recent Staff Verifications</h3>
            <button className="btn btn-sm" onClick={() => onNavigate('Staff Verification')}>Open Portal</button>
          </div>
          {staffClips.length === 0 ? (
            <EmptyState title="No staff video submissions" description="Faculty mobile classroom corroboration clips appear here with AI match candidates." />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {staffClips.map((sv) => (
                <div key={sv.id} className="stat-tile">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12 }}>{sv.staff_name}</strong>
                    <StatusBadge label={sv.outcome} tone="accent" />
                  </div>
                  <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 3 }}>
                    {sv.classroom_label} • {sv.candidate_matches.length} match(es) • {formatCampusDateTime(sv.submitted_at, timezone)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* SECTION F: Attendance & Occupancy Trends */}
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">Attendance &amp; Occupancy Trends</h3>
          <span className="badge badge-neutral">Timezone: {timezone}</span>
        </div>
        <TimelineChart data={timeline} height={195} />
      </div>

      {showResetModal && (
        <ResetOperationalModal
          token={token}
          onClose={() => setShowResetModal(false)}
          onResetComplete={(summaryText) => {
            setResetMsg(summaryText)
            onRefresh()
            void loadAuxSections()
          }}
        />
      )}
    </div>
  )
}
