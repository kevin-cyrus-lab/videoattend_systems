import { useEffect, useState } from 'react'
import { CheckCircle2, Download, Search } from 'lucide-react'
import { apiFetch, formatCampusTime } from '../api'
import type { AttendanceLedgerRow, AttendanceResponse, SessionItem } from '../types'

type Props = {
  token: string
  timezone: string
  canReview: boolean
  refreshTick: number
}

export default function AttendancePage({ token, timezone, canReview, refreshTick }: Props) {
  const [sessions, setSessions] = useState<SessionItem[]>([])
  const [sessionId, setSessionId] = useState<string>('')
  const [date, setDate] = useState('')
  const [dept, setDept] = useState('All')
  const [status, setStatus] = useState('All')
  const [q, setQ] = useState('')
  const [sortBy, setSortBy] = useState('roll')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<AttendanceResponse>({ session: null, rows: [], allRowsForExport: [], total: 0, page: 1, limit: 20, summary: null })
  const [reviewRow, setReviewRow] = useState<AttendanceLedgerRow | null>(null)
  const [decision, setDecision] = useState<'P' | 'A' | 'resolve'>('P')
  const [reason, setReason] = useState('')
  const [msg, setMsg] = useState('')

  useEffect(() => {
    void apiFetch<SessionItem[]>('/sessions', token).then((d) => {
      if (Array.isArray(d)) setSessions(d)
    }).catch(() => {})
  }, [token, refreshTick])

  useEffect(() => {
    const params = new URLSearchParams()
    if (sessionId) params.set('session_id', sessionId)
    if (date) params.set('date', date)
    if (dept !== 'All') params.set('dept', dept)
    if (status !== 'All') params.set('status', status)
    if (q) params.set('q', q)
    params.set('sort_by', sortBy)
    params.set('sort_dir', sortDir)
    params.set('page', String(page))
    params.set('limit', '20')

    void apiFetch<AttendanceResponse>(`/attendance?${params.toString()}`, token).then(setData).catch(() => {})
  }, [token, sessionId, date, dept, status, q, sortBy, sortDir, page, refreshTick])

  function toggleSort(col: string) {
    if (sortBy === col) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortBy(col); setSortDir('asc') }
  }

  function exportCsv() {
    const rows = data.allRowsForExport || data.rows || []
    const header = 'Roll,Student ID,Reg No,Name,Dept,Class,First Entry,Last Exit,Entries,Exits,Confidence,Status,Manual Reason'
    const lines = rows.map((r) => [
      r.roll,
      r.student_id,
      r.reg_no,
      `"${(r.name || '').replace(/"/g, '""')}"`,
      r.dept,
      r.class,
      r.first_entry_at || '',
      r.last_exit_at || '',
      r.entry_count,
      r.exit_count,
      r.last_confidence ? `${r.last_confidence}%` : '',
      `"${r.attendance_status}"`,
      `"${(r.review_reason || r.manual_reason || '').replace(/"/g, '""')}"`,
    ].join(','))
    const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `attendance-session-${data.session?.id || 'export'}.csv`
    a.click()
  }

  async function submitReview() {
    if (!reviewRow || !data.session) return
    if (reason.trim().length < 3) {
      setMsg('Review reason must be at least 3 characters.')
      return
    }
    try {
      await apiFetch('/attendance/review', token, {
        method: 'POST',
        body: JSON.stringify({
          session_id: data.session.id,
          roll: reviewRow.roll,
          decision,
          reason,
        }),
      })
      setReviewRow(null)
      setReason('')
      setMsg('Manual review saved and audited.')
      const params = new URLSearchParams({ session_id: String(data.session.id), page: String(page), limit: '20' })
      void apiFetch<AttendanceResponse>(`/attendance?${params.toString()}`, token).then(setData)
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Review failed')
    }
  }

  const badgeClass = (st: string) => {
    if (st.includes('Inside') || st.includes('Present')) return 'badge-ok'
    if (st === 'Exited') return 'badge-info'
    if (st.includes('Review') || st === 'Missing Exit') return 'badge-warn'
    return 'badge-neutral'
  }

  const totalPages = Math.max(1, Math.ceil((data.total || 0) / 20))

  return (
    <div>
      {msg && <div className="panel" style={{ padding: '10px 14px', borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' }}>{msg}</div>}

      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title">Attendance &amp; Occupancy Ledger</h3>
          <button className="btn btn-primary btn-sm" onClick={exportCsv}>
            <Download size={13} /> Export CSV
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10 }}>
          <div>
            <label className="field-label">Session</label>
            <select value={sessionId} onChange={(e) => { setSessionId(e.target.value); setPage(1) }}>
              <option value="">Latest / Active Session</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  #{s.id} · {s.date} P{s.period} · {s.subject || s.session_name} ({s.status})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label">Date</label>
            <input type="date" value={date} onChange={(e) => { setDate(e.target.value); setPage(1) }} />
          </div>
          <div>
            <label className="field-label">Department</label>
            <select value={dept} onChange={(e) => { setDept(e.target.value); setPage(1) }}>
              <option value="All">All Departments</option>
              <option value="CSE">CSE</option>
              <option value="ECE">ECE</option>
              <option value="IT">IT</option>
            </select>
          </div>
          <div>
            <label className="field-label">Attendance Status</label>
            <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }}>
              {['All', 'Currently Inside', 'Exited', 'Present', 'Missing Exit', 'Needs Review', 'Absent'].map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label">Search Student</label>
            <div style={{ position: 'relative' }}>
              <Search size={13} style={{ position: 'absolute', left: 10, top: 10, color: '#64748b' }} />
              <input placeholder="Name, roll, reg no..." value={q} onChange={(e) => { setQ(e.target.value); setPage(1) }} style={{ paddingLeft: 30 }} />
            </div>
          </div>
        </div>

        {data.session && (
          <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border)', display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, color: 'var(--muted)' }}>
            <span>Session: <strong style={{ color: 'var(--text)' }}>{data.session.subject || data.session.session_name}</strong> ({data.session.date} · P{data.session.period})</span>
            <span>Currently Inside: <strong style={{ color: '#059669' }}>{data.summary?.registeredInside ?? 0}</strong></span>
            <span>Exited: <strong style={{ color: '#0891b2' }}>{data.summary?.exitedCount ?? 0}</strong></span>
            <span>Unknown Detections (Separate): <strong style={{ color: '#e11d48' }}>{data.summary?.unknownUniqueTracks ?? 0}</strong></span>
          </div>
        )}
      </div>

      <div className="panel">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('roll')}>Roll</th>
                <th style={{ cursor: 'pointer' }} onClick={() => toggleSort('name')}>Student</th>
                <th>Entry Time</th>
                <th>Exit Time</th>
                <th>Cycles</th>
                <th>Confidence</th>
                <th>Status</th>
                <th>Review</th>
              </tr>
            </thead>
            <tbody>
              {(data.rows || []).map((r) => (
                <tr key={r.roll}>
                  <td className="mono">{r.roll}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{r.name}</div>
                    <div className="mono" style={{ fontSize: 10, color: '#64748b' }}>{r.reg_no || r.student_id} · {r.dept}</div>
                  </td>
                  <td className="mono" style={{ fontSize: 11 }}>{formatCampusTime(r.first_entry_at, timezone)}</td>
                  <td className="mono" style={{ fontSize: 11 }}>{formatCampusTime(r.last_exit_at, timezone)}</td>
                  <td className="mono">{r.entry_count} in / {r.exit_count} out</td>
                  <td className="mono">{r.last_confidence ? `${Number(r.last_confidence).toFixed(1)}%` : '—'}</td>
                  <td><span className={`badge ${badgeClass(r.attendance_status)}`}>{r.attendance_status}</span></td>
                  <td>
                    {r.review_reason && <div style={{ fontSize: 10, color: '#b45309', marginBottom: 3 }}>{r.review_reason}</div>}
                    {canReview ? (
                      <button className="btn btn-sm" onClick={() => { setReviewRow(r); setDecision('P'); setReason('') }}>
                        <CheckCircle2 size={11} /> Review
                      </button>
                    ) : (
                      <span style={{ color: 'var(--dim)', fontSize: 11 }}>{r.reviewed_by || 'Read-only'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, fontSize: 12, color: '#94a3b8' }}>
          <span>Showing {(data.rows || []).length} of {data.total || 0} students</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Prev</button>
            <span className="mono" style={{ padding: '4px 8px' }}>Page {page} / {totalPages}</span>
            <button className="btn btn-sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</button>
          </div>
        </div>
      </div>

      {reviewRow && (
        <div className="modal-backdrop" onClick={() => setReviewRow(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 className="panel-title">Manual Attendance Review — {reviewRow.name} (Roll {reviewRow.roll})</h3>
            <label className="field-label">Decision</label>
            <select value={decision} onChange={(e) => setDecision(e.target.value as 'P' | 'A' | 'resolve')}>
              <option value="P">Mark Present (Verified)</option>
              <option value="A">Mark Absent (Verified)</option>
              <option value="resolve">Clear Review Flag Only</option>
            </select>
            <label className="field-label">Audit Reason (required)</label>
            <textarea rows={3} placeholder="Document why this attendance record was verified or overridden..." value={reason} onChange={(e) => setReason(e.target.value)} />
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setReviewRow(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={submitReview}>Save Audit Decision</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
