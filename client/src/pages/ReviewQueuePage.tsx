import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  History,
  Search,
  ShieldAlert,
  Video,
  XCircle,
} from 'lucide-react'
import { apiFetch, formatCampusDateTime, PHOTO_BASE, staffEvidenceVideoUrl } from '../api'
import type {
  ReviewCaseHistoryItem,
  ReviewCaseItem,
  StudentRecord,
  User,
} from '../types'

type Props = {
  token: string
  user: User
  ticket: string
  timezone: string
  onRefresh: () => void
}

type CaseDetail = {
  caseItem: ReviewCaseItem
  history: ReviewCaseHistoryItem[]
  staffVideo: { id: number; submission_uid: string; sha256_hash: string; ai_summary_json?: string; outcome?: string } | null
  relatedEvents: Array<{ id: number; camera_role: string; event_status: string; confidence: number; occurred_at: string; track_id?: string }>
}

export default function ReviewQueuePage({ token, user, ticket, timezone, onRefresh }: Props) {
  const [cases, setCases] = useState<ReviewCaseItem[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<CaseDetail | null>(null)
  const [students, setStudents] = useState<StudentRecord[]>([])
  const [statusFilter, setStatusFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [action, setAction] = useState('confirm_present')
  const [correctedRoll, setCorrectedRoll] = useState('')
  const [reason, setReason] = useState('')
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  const canReview = ['admin', 'super_admin', 'campus_admin', 'faculty', 'attendance_reviewer'].includes(user.role)

  const loadList = useCallback(async () => {
    try {
      const qs = new URLSearchParams()
      if (statusFilter !== 'all') qs.set('status', statusFilter)
      if (typeFilter !== 'all') qs.set('case_type', typeFilter)
      if (search.trim()) qs.set('search', search.trim())
      const [cRes, sRes] = await Promise.all([
        apiFetch<{ cases: ReviewCaseItem[] }>(`/review-cases?${qs.toString()}`, token),
        apiFetch<StudentRecord[]>('/students', token),
      ])
      setCases(cRes.cases || [])
      setStudents(sRes || [])
      if (!selectedId && cRes.cases?.length > 0) {
        setSelectedId(cRes.cases[0].id)
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load review queue')
    }
  }, [token, statusFilter, typeFilter, search, selectedId])

  useEffect(() => {
    const t = setTimeout(() => { void loadList() }, 0)
    return () => clearTimeout(t)
  }, [loadList])

  const loadDetail = useCallback(async () => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    try {
      const d = await apiFetch<CaseDetail>(`/review-cases/${selectedId}`, token)
      setDetail(d)
    } catch {
      setDetail(null)
    }
  }, [token, selectedId])

  useEffect(() => {
    const t = setTimeout(() => { void loadDetail() }, 0)
    return () => clearTimeout(t)
  }, [loadDetail])

  async function submitDecision() {
    if (!selectedId || !reason.trim()) {
      setErr('Audit reason is mandatory for all manual review decisions.')
      return
    }
    setBusy(true)
    setErr('')
    setMsg('')
    try {
      await apiFetch(`/review-cases/${selectedId}/resolve`, token, {
        method: 'POST',
        body: JSON.stringify({
          action,
          student_roll: action === 'correct_identity' ? Number(correctedRoll) : undefined,
          reason: reason.trim(),
        }),
      })
      setMsg(`Case #${selectedId} updated (${action})`)
      setReason('')
      await loadList()
      await loadDetail()
      onRefresh()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to submit review decision')
    } finally {
      setBusy(false)
    }
  }

  const badgeForSeverity = (sev: string) => {
    if (sev === 'high') return 'badge-err'
    if (sev === 'medium') return 'badge-warn'
    return 'badge-info'
  }

  const activeCase = detail?.caseItem || cases.find((c) => c.id === selectedId) || null

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Investigation &amp; Attendance Review Queue</h2>
          <p className="page-sub">
            Three-pane forensic workspace for uncertain CCTV detections, Entry/Exit anomalies, spoofing flags, and mobile staff evidence.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: 150 }}>
            <option value="all">All Statuses</option>
            <option value="open">Open Cases</option>
            <option value="confirmed_present">Confirmed Present</option>
            <option value="confirmed_absent">Confirmed Absent</option>
            <option value="corrected">Corrected Identity</option>
            <option value="escalated">Escalated</option>
          </select>
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} style={{ width: 185 }}>
            <option value="all">All Case Types</option>
            <option value="unknown_person">Unknown / Unregistered</option>
            <option value="staff_verification">Staff Video Evidence</option>
            <option value="entry_exit_inconsistency">Entry/Exit Mismatch</option>
            <option value="static_spoof_flag">Static Spoof Flag</option>
            <option value="uncertain_recognition">Low Light / Uncertain</option>
          </select>
        </div>
      </div>

      {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.45)', background: 'var(--rose-bg)', marginBottom: 12, color: '#fca5a5' }}>{err}</div>}
      {msg && <div className="card" style={{ borderColor: 'rgba(16,185,129,0.45)', background: 'var(--emerald-bg)', marginBottom: 12, color: '#6ee7b7' }}>{msg}</div>}

      <div className="investigate-layout">
        {/* LEFT PANE: Case List */}
        <div className="card" style={{ padding: 10 }}>
          <div style={{ position: 'relative', marginBottom: 10 }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--dim)' }} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter case, student, camera…"
              style={{ paddingLeft: 28 }}
            />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '72vh', overflowY: 'auto' }}>
            {cases.length === 0 ? (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--dim)' }}>
                No review cases in queue. Uncertain CCTV observations, Entry/Exit anomalies, and Staff Video submissions appear here automatically.
              </div>
            ) : (
              cases.map((c) => (
                <button
                  key={c.id}
                  onClick={() => setSelectedId(c.id)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    padding: '9px 10px',
                    borderRadius: 5,
                    border: c.id === selectedId ? '1px solid var(--accent-bright)' : '1px solid var(--border)',
                    background: c.id === selectedId ? 'rgba(37,99,235,0.14)' : 'var(--bg-elevated)',
                    color: 'var(--text)',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <span className={`badge ${badgeForSeverity(c.severity)}`}>{c.case_type.replace(/_/g, ' ')}</span>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>#{c.id}</span>
                  </div>
                  <div style={{ fontWeight: 600, fontSize: 12 }}>
                    {c.student_name || c.staff_name || 'Unidentified Observation'}
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4, fontSize: 11, color: 'var(--muted)' }}>
                    <span>{c.camera_name || (c.staff_verification_id ? 'Mobile Staff Clip' : 'System')}</span>
                    <span className="badge badge-neutral" style={{ fontSize: 10 }}>{c.status}</span>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* CENTER PANE: Visual Evidence & Footage */}
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Video size={15} color="#3b82f6" /> Forensic Evidence &amp; Reference Comparison</h3>
            {activeCase && <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>{activeCase.case_uid}</span>}
          </div>
          {!activeCase ? (
            <div style={{ padding: 48, textAlign: 'center', color: 'var(--dim)' }}>Select a review case from the queue to inspect visual evidence.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="grid-2">
                <div className="stat-tile">
                  <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--dim)', textTransform: 'uppercase', marginBottom: 6 }}>
                    Registered Profile Reference
                  </div>
                  <div style={{ height: 170, background: '#05070a', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                    {activeCase.student_photo || activeCase.reference_photo ? (
                      <img
                        src={`${PHOTO_BASE}/${activeCase.student_photo || activeCase.reference_photo}`}
                        alt="Student reference"
                        style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                      />
                    ) : (
                      <span style={{ color: 'var(--dim)', fontSize: 11 }}>No registered student linked yet</span>
                    )}
                  </div>
                </div>

                <div className="stat-tile">
                  <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--dim)', textTransform: 'uppercase', marginBottom: 6 }}>
                    CCTV Snapshot / Detection Crop
                  </div>
                  <div style={{ height: 170, background: '#05070a', borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                    {activeCase.snapshot_path && ticket ? (
                      <img
                        src={`${PHOTO_BASE.replace(/\/photos$/, '')}${activeCase.snapshot_path}?ticket=${encodeURIComponent(ticket)}`}
                        alt="Detection snapshot"
                        style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                      />
                    ) : (
                      <span style={{ color: 'var(--dim)', fontSize: 11 }}>Thumbnail disabled by privacy retention policy</span>
                    )}
                  </div>
                </div>
              </div>

              {detail?.staffVideo && ticket && (
                <div className="stat-tile">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <strong style={{ fontSize: 12 }}>Staff Mobile Classroom Video Evidence ({detail.staffVideo.submission_uid})</strong>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
                      SHA-256: {detail.staffVideo.sha256_hash.slice(0, 16)}…
                    </span>
                  </div>
                  <video
                    controls
                    playsInline
                    src={staffEvidenceVideoUrl(detail.staffVideo.id, ticket)}
                    style={{ width: '100%', maxHeight: 280, borderRadius: 4, background: '#000' }}
                  />
                </div>
              )}

              <div className="stat-tile">
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', marginBottom: 6 }}>Case Telemetry &amp; Context</div>
                <div className="grid-3" style={{ fontSize: 12 }}>
                  <div><span style={{ color: 'var(--dim)' }}>Timestamp:</span><br /><span className="mono">{formatCampusDateTime(activeCase.created_at, timezone)}</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>Confidence / Quality:</span><br /><span className="mono">{Math.round(activeCase.confidence || 0)}% / {Math.round(activeCase.face_quality || 0)}%</span></div>
                  <div><span style={{ color: 'var(--dim)' }}>Lighting Status:</span><br /><span>{activeCase.lighting_status || 'normal'}</span></div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* RIGHT PANE: Identity, Related Events & Review Adjudication */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><ClipboardCheck size={15} color="#10b981" /> Adjudication &amp; Audit Decision</h3>
            </div>
            {!activeCase ? (
              <div style={{ color: 'var(--dim)', fontSize: 12 }}>No case selected.</div>
            ) : (
              <>
                <div className="stat-tile" style={{ marginBottom: 10 }}>
                  <div style={{ fontWeight: 700 }}>{activeCase.student_name || 'Unresolved Identity'}</div>
                  <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                    {activeCase.student_reg_no ? `Reg: ${activeCase.student_reg_no} • ${activeCase.student_class}` : 'Requires authorized human review'}
                  </div>
                </div>

                {canReview ? (
                  <>
                    <label className="field-label">Reviewer Action</label>
                    <select value={action} onChange={(e) => setAction(e.target.value)}>
                      <option value="confirm_present">Confirm Present</option>
                      <option value="confirm_absent">Confirm Absent</option>
                      <option value="reject_candidate">Reject Candidate</option>
                      <option value="correct_identity">Correct Student Identity</option>
                      <option value="request_more_evidence">Request More Evidence</option>
                      <option value="escalate">Escalate to Campus Admin</option>
                      <option value="mark_inconclusive">Mark Inconclusive</option>
                    </select>

                    {action === 'correct_identity' && (
                      <>
                        <label className="field-label">Assign Verified Student</label>
                        <select value={correctedRoll} onChange={(e) => setCorrectedRoll(e.target.value)}>
                          <option value="">Select student…</option>
                          {students.map((st) => (
                            <option key={st.roll} value={st.roll}>
                              Roll {st.roll} — {st.name} ({st.reg_no})
                            </option>
                          ))}
                        </select>
                      </>
                    )}

                    <label className="field-label">Mandatory Audit Reason</label>
                    <textarea
                      rows={3}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="Document visual or corroborating evidence basis…"
                    />
                    <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                      <button className="btn btn-primary" style={{ flex: 1 }} disabled={busy} onClick={() => void submitDecision()}>
                        <CheckCircle2 size={13} /> Record Audited Decision
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="badge badge-neutral">
                    <ShieldAlert size={12} /> Read-only view ({user.role})
                  </div>
                )}
              </>
            )}
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><History size={14} /> Immutable Case History</h3>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 240, overflowY: 'auto' }}>
              {(detail?.history || []).length === 0 ? (
                <div style={{ color: 'var(--dim)', fontSize: 11 }}>No prior review actions logged.</div>
              ) : (
                detail?.history.map((h) => (
                  <div key={h.id} className="stat-tile" style={{ fontSize: 11 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                      <span>{h.action}</span>
                      <span className="mono" style={{ color: 'var(--dim)', fontSize: 10 }}>{formatCampusDateTime(h.created_at, timezone)}</span>
                    </div>
                    <div style={{ color: 'var(--muted)', marginTop: 2 }}>{h.reason}</div>
                    <div style={{ color: 'var(--dim)', marginTop: 2, fontSize: 10 }}>By {h.actor_name} ({h.actor_role})</div>
                  </div>
                ))
              )}
            </div>
          </div>

          {detail && detail.relatedEvents.length > 0 && (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title"><AlertTriangle size={14} /> Related Session Events</h3>
              </div>
              {detail.relatedEvents.map((ev) => (
                <div key={ev.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, padding: '4px 0', borderBottom: '1px solid var(--border)' }}>
                  <span><XCircle size={10} style={{ display: 'none' }} />{ev.camera_role.toUpperCase()} ({Math.round(ev.confidence)}%)</span>
                  <span className="mono" style={{ color: 'var(--muted)' }}>{formatCampusDateTime(ev.occurred_at, timezone)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
