import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, Pause, Play, Plus, Square } from 'lucide-react'
import { apiFetch, formatCampusDateTime } from '../api'
import type { SessionItem, SubjectItem } from '../types'

type Props = {
  token: string
  timezone: string
  canManage: boolean
  refreshTick: number
  onSessionChange: () => void
}

export default function SessionsPage({ token, timezone, canManage, refreshTick, onSessionChange }: Props) {
  const [sessions, setSessions] = useState<SessionItem[]>([])
  const [subjects, setSubjects] = useState<SubjectItem[]>([])
  const [showCreate, setShowCreate] = useState(false)
  const [subjectId, setSubjectId] = useState('')
  const [period, setPeriod] = useState(1)
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10))
  const [sessionName, setSessionName] = useState('')
  const [msg, setMsg] = useState('')

  const load = useCallback(async () => {
    try {
      const [sessData, subjData] = await Promise.all([
        apiFetch<SessionItem[]>('/sessions', token),
        apiFetch<SubjectItem[]>('/subjects', token),
      ])
      if (Array.isArray(sessData)) setSessions(sessData)
      if (Array.isArray(subjData)) {
        setSubjects(subjData)
        setSubjectId((prev) => (prev || (subjData[0] ? String(subjData[0].id) : '')))
      }
    } catch {
      // ignore
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load, refreshTick])

  async function createSession() {
    setMsg('')
    try {
      await apiFetch('/sessions', token, {
        method: 'POST',
        body: JSON.stringify({
          subject_id: Number(subjectId),
          period: Number(period),
          date,
          session_name: sessionName || undefined,
        }),
      })
      setShowCreate(false)
      setSessionName('')
      setMsg('Session created.')
      void load()
      onSessionChange()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to create session')
    }
  }

  async function transition(id: number, action: 'start' | 'pause' | 'resume' | 'stop' | 'approve') {
    setMsg('')
    try {
      const r = await apiFetch<{ pending?: number }>(`/sessions/${id}/${action}`, token, { method: 'POST' })
      setMsg(action === 'approve' ? `Session #${id} finalized (${r.pending ?? 0} pending manual review).` : `Session #${id} → ${action}.`)
      void load()
      onSessionChange()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Transition failed')
    }
  }

  const badgeClass = (s: string) => {
    if (s === 'active') return 'badge-ok'
    if (s === 'paused') return 'badge-warn'
    if (s === 'final') return 'badge-info'
    return 'badge-neutral'
  }

  return (
    <div>
      {msg && <div className="panel" style={{ padding: '10px 14px', borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' }}>{msg}</div>}

      <div className="panel">
        <div className="panel-header">
          <div>
            <h3 className="panel-title">Attendance Sessions &amp; Lifecycle Control</h3>
            <div style={{ fontSize: 12, color: '#94a3b8' }}>
              Only an <strong>active</strong> session receives live Entry and Exit camera events.
            </div>
          </div>
          {canManage && (
            <button className="btn btn-primary btn-sm" onClick={() => setShowCreate(true)}>
              <Plus size={13} /> New Session
            </button>
          )}
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Session / Subject</th>
                <th>Class · Period</th>
                <th>Date</th>
                <th>Operator</th>
                <th>Entries / Exits / Inside</th>
                <th>Unknowns</th>
                <th>Status</th>
                {canManage && <th>Controls</th>}
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td className="mono">#{s.id}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>
                      {s.session_name || s.subject}
                      {s.is_test_session ? <span className="badge badge-warn" style={{ marginLeft: 6 }}>TEST</span> : null}
                    </div>
                    <div style={{ fontSize: 11, color: '#64748b' }}>
                      {s.active_started_at ? `Started ${formatCampusDateTime(s.active_started_at, timezone)}` : 'Not yet started'}
                    </div>
                  </td>
                  <td>{s.class} · P{s.period}</td>
                  <td className="mono">{s.date}</td>
                  <td>{s.operator_name || s.created_by || '—'}</td>
                  <td className="mono">{s.entry_count ?? 0} / {s.exit_count ?? 0} / <strong style={{ color: '#059669' }}>{s.currently_inside ?? 0}</strong></td>
                  <td className="mono" style={{ color: (s.unknown_count ?? 0) > 0 ? '#e11d48' : 'var(--dim)' }}>{s.unknown_count ?? 0}</td>
                  <td><span className={`badge ${badgeClass(s.status)}`}>{s.status}</span></td>
                  {canManage && (
                    <td>
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        {(s.status === 'draft' || s.status === 'scheduled' || s.status === 'stopped') && (
                          <button className="btn btn-sm btn-emerald" onClick={() => { void transition(s.id, 'start') }}>
                            <Play size={11} /> Start
                          </button>
                        )}
                        {s.status === 'active' && (
                          <>
                            <button className="btn btn-sm" onClick={() => { void transition(s.id, 'pause') }}>
                              <Pause size={11} /> Pause
                            </button>
                            <button className="btn btn-sm btn-danger" onClick={() => { void transition(s.id, 'stop') }}>
                              <Square size={11} /> Stop
                            </button>
                          </>
                        )}
                        {s.status === 'paused' && (
                          <>
                            <button className="btn btn-sm btn-emerald" onClick={() => { void transition(s.id, 'resume') }}>
                              <Play size={11} /> Resume
                            </button>
                            <button className="btn btn-sm btn-danger" onClick={() => { void transition(s.id, 'stop') }}>
                              <Square size={11} /> Stop
                            </button>
                          </>
                        )}
                        {s.status !== 'final' && (
                          <button className="btn btn-sm btn-primary" onClick={() => { void transition(s.id, 'approve') }}>
                            <CheckCircle2 size={11} /> Finalize
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showCreate && (
        <div className="modal-backdrop" onClick={() => setShowCreate(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 className="panel-title">Create Attendance Session</h3>
            <label className="field-label">Subject</label>
            <select value={subjectId} onChange={(e) => setSubjectId(e.target.value)}>
              {subjects.map((sb) => (
                <option key={sb.id} value={sb.id}>{sb.name} ({sb.class}) — {sb.faculty}</option>
              ))}
            </select>
            <label className="field-label">Custom Session Name (optional)</label>
            <input placeholder="e.g., Morning Lecture Demo" value={sessionName} onChange={(e) => setSessionName(e.target.value)} />
            <div className="grid-2">
              <div>
                <label className="field-label">Date</label>
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </div>
              <div>
                <label className="field-label">Period</label>
                <select value={period} onChange={(e) => setPeriod(Number(e.target.value))}>
                  {[1, 2, 3, 4, 5, 6, 7, 8].map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setShowCreate(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => { void createSession() }}>Create Session</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
