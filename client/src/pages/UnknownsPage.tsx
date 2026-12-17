import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Check, Flag, Link2, Trash2, X } from 'lucide-react'
import { API_BASE, apiFetch, formatCampusDateTime } from '../api'
import type { SessionItem, StudentRecord, UnknownDetectionRow, UnknownStats } from '../types'

type Props = {
  token: string
  ticket: string
  timezone: string
  canReview: boolean
  refreshTick: number
}

export default function UnknownsPage({ token, ticket, timezone, canReview, refreshTick }: Props) {
  const [rows, setRows] = useState<UnknownDetectionRow[]>([])
  const [stats, setStats] = useState<UnknownStats>({ uniqueTracks: 0, entryUnknowns: 0, exitUnknowns: 0, unreviewed: 0, flagged: 0, estimatedInside: 0 })
  const [sessions, setSessions] = useState<SessionItem[]>([])
  const [students, setStudents] = useState<StudentRecord[]>([])
  const [sessionId, setSessionId] = useState('')
  const [cameraRole, setCameraRole] = useState('all')
  const [reviewStatus, setReviewStatus] = useState('all')
  const [assocTarget, setAssocTarget] = useState<UnknownDetectionRow | null>(null)
  const [assocRoll, setAssocRoll] = useState('')
  const [assocNotes, setAssocNotes] = useState('')
  const [msg, setMsg] = useState('')

  const load = useCallback(async () => {
    const params = new URLSearchParams()
    if (sessionId) params.set('session_id', sessionId)
    if (cameraRole !== 'all') params.set('camera_role', cameraRole)
    if (reviewStatus !== 'all') params.set('review_status', reviewStatus)

    try {
      const d = await apiFetch<{ rows: UnknownDetectionRow[]; stats: UnknownStats }>(`/unknowns?${params.toString()}`, token)
      setRows(d.rows || [])
      setStats(d.stats)
    } catch {
      // ignore
    }
  }, [token, sessionId, cameraRole, reviewStatus])

  useEffect(() => {
    void apiFetch<SessionItem[]>('/sessions', token).then((d) => { if (Array.isArray(d)) setSessions(d) }).catch(() => {})
    void apiFetch<StudentRecord[]>('/students', token).then((d) => { if (Array.isArray(d)) setStudents(d) }).catch(() => {})
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load, refreshTick])

  async function act(id: number, action: string, extra: Record<string, unknown> = {}) {
    setMsg('')
    try {
      await apiFetch(`/unknowns/${id}/review`, token, {
        method: 'POST',
        body: JSON.stringify({ action, ...extra }),
      })
      setMsg(`Unknown observation #${id} updated (${action}).`)
      setAssocTarget(null)
      setAssocNotes('')
      void load()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Action failed')
    }
  }

  return (
    <div>
      {msg && <div className="panel" style={{ padding: '10px 14px', borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' }}>{msg}</div>}

      <div className="panel" style={{ borderColor: stats.uniqueTracks > 0 ? 'rgba(239,68,68,0.45)' : undefined, background: stats.uniqueTracks > 0 ? 'var(--rose-bg)' : undefined }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700, color: stats.uniqueTracks > 0 ? '#f87171' : 'var(--text)' }}>
              <AlertTriangle size={18} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {stats.uniqueTracks} Unregistered {stats.uniqueTracks === 1 ? 'Person' : 'People'} Detected
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
              Counts are temporally deduplicated per track ID. Unregistered faces are never auto-enrolled or forced to registered students.
            </div>
          </div>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <div><span style={{ color: 'var(--dim)', fontSize: 11 }}>ENTRY TRACKS</span><div className="mono" style={{ fontSize: 18, fontWeight: 700 }}>{stats.entryUnknowns}</div></div>
            <div><span style={{ color: 'var(--dim)', fontSize: 11 }}>EXIT TRACKS</span><div className="mono" style={{ fontSize: 18, fontWeight: 700 }}>{stats.exitUnknowns}</div></div>
            <div><span style={{ color: 'var(--dim)', fontSize: 11 }}>UNREVIEWED</span><div className="mono" style={{ fontSize: 18, fontWeight: 700, color: '#d97706' }}>{stats.unreviewed}</div></div>
            <div><span style={{ color: 'var(--dim)', fontSize: 11 }}>EST. INSIDE</span><div className="mono" style={{ fontSize: 18, fontWeight: 700 }}>{stats.estimatedInside}</div></div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
          <div>
            <label className="field-label">Session</label>
            <select value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
              <option value="">All Sessions</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>#{s.id} · {s.date} P{s.period} · {s.subject || s.session_name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label">Camera Source</label>
            <select value={cameraRole} onChange={(e) => setCameraRole(e.target.value)}>
              <option value="all">Both Cameras</option>
              <option value="entry">Entry Camera Only</option>
              <option value="exit">Exit Camera Only</option>
            </select>
          </div>
          <div>
            <label className="field-label">Review Status</label>
            <select value={reviewStatus} onChange={(e) => setReviewStatus(e.target.value)}>
              {['all', 'unreviewed', 'reviewed', 'associated', 'flagged', 'dismissed'].map((st) => (
                <option key={st} value={st}>{st}</option>
              ))}
            </select>
          </div>
        </div>
      </div>

      <div className="panel">
        {rows.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 28, color: '#64748b' }}>
            No unregistered person detections matching current filters.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Crop</th>
                  <th>Track ID</th>
                  <th>Camera</th>
                  <th>First Seen</th>
                  <th>Last Seen</th>
                  <th>Frames</th>
                  <th>Det. Conf</th>
                  <th>Status</th>
                  {canReview && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((u) => (
                  <tr key={u.id}>
                    <td>
                      {u.thumbnail_path && ticket ? (
                        <img
                          src={`${API_BASE}/unknowns/${u.id}/thumbnail?ticket=${encodeURIComponent(ticket)}`}
                          style={{ width: 40, height: 40, borderRadius: 6, objectFit: 'cover' }}
                          alt={`Unknown ${u.track_id}`}
                        />
                      ) : (
                        <div style={{ width: 40, height: 40, borderRadius: 6, background: '#e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: 'var(--dim)' }}>
                          No Img
                        </div>
                      )}
                    </td>
                    <td className="mono">{u.track_id}</td>
                    <td>
                      <span className={`badge ${u.camera_role === 'entry' ? 'badge-ok' : 'badge-warn'}`}>
                        {u.camera_role.toUpperCase()}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: 11 }}>{formatCampusDateTime(u.first_seen_at, timezone)}</td>
                    <td className="mono" style={{ fontSize: 11 }}>{formatCampusDateTime(u.last_seen_at, timezone)}</td>
                    <td className="mono">{u.observation_count}</td>
                    <td className="mono">{u.detection_confidence ? `${Number(u.detection_confidence).toFixed(1)}%` : '—'}</td>
                    <td>
                      <span className={`badge ${
                        u.review_status === 'flagged' ? 'badge-err'
                          : u.review_status === 'associated' ? 'badge-ok'
                            : u.review_status === 'unreviewed' ? 'badge-warn'
                              : 'badge-neutral'
                      }`}>
                        {u.review_status}
                      </span>
                      {u.associated_name && <div style={{ fontSize: 10, color: '#059669', marginTop: 2 }}>→ {u.associated_name}</div>}
                    </td>
                    {canReview && (
                      <td>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          <button className="btn btn-sm" title="Mark Reviewed" onClick={() => { void act(u.id, 'mark_reviewed') }}>
                            <Check size={11} />
                          </button>
                          <button className="btn btn-sm btn-primary" title="Associate to Student" onClick={() => { setAssocTarget(u); setAssocRoll(students[0]?.roll ? String(students[0].roll) : ''); setAssocNotes('') }}>
                            <Link2 size={11} />
                          </button>
                          <button className="btn btn-sm" title="Flag Suspicious" onClick={() => { void act(u.id, 'flag_suspicious') }}>
                            <Flag size={11} color="#f59e0b" />
                          </button>
                          <button className="btn btn-sm" title="Dismiss False Positive" onClick={() => { void act(u.id, 'dismiss') }}>
                            <X size={11} />
                          </button>
                          <button className="btn btn-sm btn-danger" title="Delete" onClick={() => { void act(u.id, 'delete') }}>
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {assocTarget && (
        <div className="modal-backdrop" onClick={() => setAssocTarget(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 className="panel-title">Manual Identity Verification — Track {assocTarget.track_id}</h3>
            <p style={{ fontSize: 12, color: '#94a3b8' }}>
              Only associate an unknown observation with a registered student after authorized manual verification. This creates an audited attendance record without automatically modifying biometric templates.
            </p>
            <label className="field-label">Registered Student</label>
            <select value={assocRoll} onChange={(e) => setAssocRoll(e.target.value)}>
              {students.map((s) => (
                <option key={s.roll} value={s.roll}>Roll {s.roll} — {s.name} ({s.reg_no})</option>
              ))}
            </select>
            <label className="field-label">Verification Reason (required)</label>
            <textarea rows={3} placeholder="e.g., Confirmed student identity visually in doorway footage" value={assocNotes} onChange={(e) => setAssocNotes(e.target.value)} />
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setAssocTarget(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => { void act(assocTarget.id, 'associate', { roll: Number(assocRoll), notes: assocNotes }) }}>
                Verify &amp; Associate
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
