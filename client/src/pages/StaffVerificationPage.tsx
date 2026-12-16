import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, FileCheck2, ShieldAlert, Video } from 'lucide-react'
import { apiFetch, formatCampusDateTime, staffEvidenceVideoUrl } from '../api'
import type { StaffVerificationItem, User } from '../types'

type Props = {
  token: string
  user: User
  ticket: string
  timezone: string
}

export default function StaffVerificationPage({ token, user, ticket, timezone }: Props) {
  const [items, setItems] = useState<StaffVerificationItem[]>([])
  const [selected, setSelected] = useState<StaffVerificationItem | null>(null)
  const [outcome, setOutcome] = useState('confirmed_by_staff')
  const [reason, setReason] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const canReview = ['admin', 'super_admin', 'campus_admin', 'faculty', 'attendance_reviewer'].includes(user.role)

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ verifications: StaffVerificationItem[] }>('/staff/verifications', token)
      setItems(r.verifications || [])
      if (!selected && r.verifications?.length > 0) setSelected(r.verifications[0])
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load staff verifications')
    }
  }, [token, selected])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function submitReview() {
    if (!selected || !reason.trim()) {
      setErr('Decision reason is required.')
      return
    }
    setErr('')
    setMsg('')
    try {
      await apiFetch(`/staff/verifications/${selected.id}/review`, token, {
        method: 'POST',
        body: JSON.stringify({ outcome, reason: reason.trim() }),
      })
      setMsg(`Updated ${selected.submission_uid} -> ${outcome}`)
      setReason('')
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to save verification review')
    }
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Staff Video Cross-Verification</h2>
          <p className="page-sub">
            Corroborating classroom video evidence submitted by faculty via the Mobile Staff Portal (SHA-256 verified).
          </p>
        </div>
      </div>

      {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.4)', background: 'var(--rose-bg)', marginBottom: 12 }}>{err}</div>}
      {msg && <div className="card" style={{ borderColor: 'rgba(16,185,129,0.4)', background: 'var(--emerald-bg)', marginBottom: 12 }}>{msg}</div>}

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><FileCheck2 size={15} color="#3b82f6" /> Submitted Classroom Evidence ({items.length})</h3>
          </div>
          {items.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--dim)' }}>
              No mobile classroom verification videos have been submitted yet. Staff can submit clips from the Mobile Staff Portal.
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID / Faculty</th>
                    <th>Classroom</th>
                    <th>AI Quality</th>
                    <th>Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((it) => (
                    <tr
                      key={it.id}
                      onClick={() => setSelected(it)}
                      style={{ cursor: 'pointer', background: selected?.id === it.id ? 'rgba(37,99,235,0.12)' : undefined }}
                    >
                      <td>
                        <div style={{ fontWeight: 600 }}>{it.staff_name}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{it.submission_uid}</div>
                      </td>
                      <td>
                        <div>{it.classroom_label}</div>
                        <div style={{ fontSize: 11, color: 'var(--muted)' }}>{it.subject_name || 'General'}</div>
                      </td>
                      <td>
                        <span className={`badge ${it.ai_quality_status === 'good' ? 'badge-ok' : 'badge-warn'}`}>
                          {it.ai_quality_status} ({it.detected_faces_count} faces)
                        </span>
                      </td>
                      <td>
                        <span className="badge badge-info">{it.outcome}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Video size={15} color="#10b981" /> Forensic Clip Inspection</h3>
          </div>
          {!selected ? (
            <div style={{ padding: 36, textAlign: 'center', color: 'var(--dim)' }}>Select a submission to inspect video and AI candidates.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {selected.duplicate_of_uid && (
                <div className="badge badge-err">
                  <ShieldAlert size={13} /> Duplicate Video Hash Detected (matches {selected.duplicate_of_uid})
                </div>
              )}
              {ticket && (
                <video
                  controls
                  playsInline
                  src={staffEvidenceVideoUrl(selected.id, ticket)}
                  style={{ width: '100%', maxHeight: 260, background: '#000', borderRadius: 5 }}
                />
              )}
              <div className="stat-tile" style={{ fontSize: 11 }}>
                <div><strong>Server Received:</strong> <span className="mono">{formatCampusDateTime(selected.submitted_at, timezone)}</span></div>
                <div><strong>Duration / Size:</strong> <span className="mono">{selected.duration_sec}s • {(selected.file_size_bytes / 1024 / 1024).toFixed(2)} MB</span></div>
                <div><strong>SHA-256 Digest:</strong> <span className="mono">{selected.sha256_hash}</span></div>
              </div>

              {selected.ai_summary?.limitations && (
                <div className="stat-tile" style={{ borderColor: 'rgba(245,158,11,0.35)', fontSize: 11, color: '#fcd34d' }}>
                  <strong>Verification Scope &amp; Limitations:</strong>
                  <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                    {selected.ai_summary.limitations.map((lim, i) => <li key={i}>{lim}</li>)}
                  </ul>
                </div>
              )}

              <div>
                <strong style={{ fontSize: 12 }}>AI-Assisted Candidate Matches ({selected.candidate_matches.length})</strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                  {selected.candidate_matches.length === 0 ? (
                    <span style={{ fontSize: 11, color: 'var(--dim)' }}>No registered students matched threshold in clip.</span>
                  ) : (
                    selected.candidate_matches.map((m) => (
                      <span key={m.roll} className="badge badge-ok">
                        #{m.roll} {m.name} ({Math.round(m.best_confidence)}%)
                      </span>
                    ))
                  )}
                </div>
              </div>

              {canReview && (
                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                  <label className="field-label">Staff Verification Outcome</label>
                  <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
                    <option value="confirmed_by_staff">Confirmed by Staff</option>
                    <option value="ai_assisted_match">AI-Assisted Match Approved</option>
                    <option value="partially_verified">Partially Verified</option>
                    <option value="needs_manual_review">Needs Manual Review</option>
                    <option value="rejected">Rejected</option>
                    <option value="escalated">Escalated</option>
                  </select>
                  <label className="field-label">Verification Reason</label>
                  <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Record decision basis…" />
                  <button className="btn btn-primary" style={{ marginTop: 10, width: '100%' }} onClick={() => void submitReview()}>
                    <CheckCircle2 size={13} /> Save Verification Outcome
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
