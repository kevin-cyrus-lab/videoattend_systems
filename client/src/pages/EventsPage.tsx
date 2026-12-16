import { useCallback, useEffect, useState } from 'react'
import { Activity, AlertTriangle, Radio } from 'lucide-react'
import { apiFetch, formatCampusDateTime } from '../api'
import type { OverviewResponse, User } from '../types'
import UnknownsPage from './UnknownsPage'

type Props = {
  token: string
  user: User
  ticket: string
  timezone: string
  overview: OverviewResponse | null
  refreshTick: number
  onRefresh: () => void
}

type EventRow = {
  id: number
  event_uid: string
  student_roll: number | null
  student_name: string
  reg_no: string
  camera_role: string
  camera_uid?: string
  event_type: string
  track_id?: string
  confidence: number
  face_quality?: number
  lighting_status?: string
  liveness_flag?: string
  event_status: string
  occurred_at: string
}

export default function EventsPage({ token, user, ticket, timezone, overview, refreshTick }: Props) {
  const [tab, setTab] = useState<'stream' | 'unknowns'>('stream')
  const [events, setEvents] = useState<EventRow[]>([])
  const [sessionId, setSessionId] = useState<string>('')
  const canReview = ['admin', 'super_admin', 'campus_admin', 'faculty', 'attendance_reviewer'].includes(user.role)
  const displaySessionId = overview?.displaySession?.id

  const load = useCallback(async () => {
    const sid = sessionId || (displaySessionId ? String(displaySessionId) : '')
    const qs = sid ? `?session_id=${sid}` : ''
    try {
      const rows = await apiFetch<EventRow[]>(`/attendance/events${qs}`, token)
      setEvents(Array.isArray(rows) ? rows : [])
    } catch {
      setEvents([])
    }
  }, [token, sessionId, displaySessionId])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load, refreshTick])

  const unknownBadge = overview?.summary?.unreviewedUnknowns || 0

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Events &amp; Unregistered Observations</h2>
          <p className="page-sub">
            Real-time recognition event stream and track-deduplicated unregistered person detections.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className={`btn btn-sm ${tab === 'stream' ? 'btn-primary' : ''}`} onClick={() => setTab('stream')}>
            <Radio size={12} /> Recognition Event Feed ({events.length})
          </button>
          <button className={`btn btn-sm ${tab === 'unknowns' ? 'btn-primary' : ''}`} onClick={() => setTab('unknowns')}>
            <AlertTriangle size={12} /> Unknown People ({unknownBadge} unreviewed)
          </button>
        </div>
      </div>

      {tab === 'stream' ? (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Activity size={15} color="#3b82f6" /> Chronological Camera Event Log</h3>
            <div style={{ width: 170 }}>
              <input
                value={sessionId}
                onChange={(e) => setSessionId(e.target.value)}
                placeholder={`Session #${overview?.displaySession?.id || 'active'}`}
              />
            </div>
          </div>
          {events.length === 0 ? (
            <div style={{ padding: 32, textAlign: 'center', color: 'var(--dim)' }}>
              No confirmed camera events recorded for the current session yet.
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Time ({timezone})</th>
                    <th>Camera / Role</th>
                    <th>Student</th>
                    <th>Track ID</th>
                    <th>Confidence</th>
                    <th>Quality / Light</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((ev) => (
                    <tr key={ev.id}>
                      <td className="mono" style={{ fontSize: 11 }}>{formatCampusDateTime(ev.occurred_at, timezone)}</td>
                      <td>
                        <span className={`badge ${ev.camera_role === 'entry' ? 'badge-ok' : ev.camera_role === 'exit' ? 'badge-warn' : 'badge-info'}`}>
                          {(ev.camera_uid || ev.camera_role).toUpperCase()}
                        </span>
                      </td>
                      <td>
                        <strong>{ev.student_name}</strong>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>Roll {ev.student_roll} • {ev.reg_no}</div>
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>{ev.track_id || '—'}</td>
                      <td className="mono">{Math.round(ev.confidence || 0)}%</td>
                      <td>
                        <span className="mono" style={{ fontSize: 11 }}>{Math.round(ev.face_quality || 0)}%</span>
                        <span className="badge badge-neutral" style={{ marginLeft: 5 }}>{ev.lighting_status || 'normal'}</span>
                      </td>
                      <td>
                        <span className={`badge ${ev.event_status === 'confirmed' || ev.event_status === 'reviewed_confirmed' ? 'badge-ok' : 'badge-warn'}`}>
                          {ev.event_status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <UnknownsPage
          token={token}
          ticket={ticket}
          timezone={timezone}
          canReview={canReview}
          refreshTick={refreshTick}
        />
      )}
    </div>
  )
}
