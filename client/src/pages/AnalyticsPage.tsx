import { useEffect, useState } from 'react'
import { BarChart3, Info } from 'lucide-react'
import { apiFetch } from '../api'
import { TimelineChart } from '../components/SvgCharts'
import type { AnalyticsResponse } from '../types'

type Props = {
  token: string
  refreshTick: number
}

export default function AnalyticsPage({ token, refreshTick }: Props) {
  const [data, setData] = useState<AnalyticsResponse | null>(null)
  const [sessionId, setSessionId] = useState('')

  useEffect(() => {
    const q = sessionId ? `?session_id=${sessionId}` : ''
    void apiFetch<AnalyticsResponse>(`/analytics${q}`, token).then(setData).catch(() => {})
  }, [token, sessionId, refreshTick])

  if (!data) return <div className="panel">Loading database-backed analytics...</div>

  const summary = data.summary
  const unk = data.unknownStats

  return (
    <div>
      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title"><BarChart3 size={16} /> Operational &amp; Attendance Analytics</h3>
          <select style={{ width: 280 }} value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
            <option value="">Latest / Active Session</option>
            {(data.sessionAttendance || []).map((s) => (
              <option key={s.id} value={s.id}>#{s.id} · {s.label} · {s.subject}</option>
            ))}
          </select>
        </div>
        <div style={{ fontSize: 12, color: '#94a3b8', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <span className="badge badge-ok">Measured: DB Events &amp; Sessions</span>
          <span className="badge badge-info">Estimated: Unknown Inside Count</span>
          <span className="badge badge-warn">Unavailable: Recognition Accuracy (No Ground-Truth Dataset)</span>
        </div>
      </div>

      <div className="kpi-grid">
        <div className="kpi-card" style={{ borderTopColor: '#059669' }}>
          <div className="kpi-label">Attendance Rate <span className="badge badge-ok">Measured</span></div>
          <div className="kpi-value" style={{ color: '#059669' }}>{summary?.attendancePct ?? 0}%</div>
          <div className="kpi-sub">{summary?.attendedStudents ?? 0} of {data.totalStudents} registered</div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#4f46e5' }}>
          <div className="kpi-label">Peak Occupancy <span className="badge badge-ok">Measured</span></div>
          <div className="kpi-value" style={{ color: '#4f46e5' }}>{data.peakOccupancy ?? 0}</div>
          <div className="kpi-sub">Max concurrent registered students inside</div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#e11d48' }}>
          <div className="kpi-label">Unknown Tracks <span className="badge badge-ok">Measured</span></div>
          <div className="kpi-value" style={{ color: '#e11d48' }}>{unk?.total_tracks ?? 0}</div>
          <div className="kpi-sub">{unk?.entry_tracks ?? 0} entry · {unk?.exit_tracks ?? 0} exit</div>
        </div>
        <div className="kpi-card" style={{ borderTopColor: '#d97706' }}>
          <div className="kpi-label">False-Positive Review Rate <span className="badge badge-ok">Measured</span></div>
          <div className="kpi-value" style={{ color: '#d97706' }}>
            {data.falsePositiveReviewRatePct !== null ? `${data.falsePositiveReviewRatePct}%` : 'N/A'}
          </div>
          <div className="kpi-sub">{unk?.dismissed ?? 0} dismissed of {unk?.total_tracks ?? 0} reviewed tracks</div>
        </div>
      </div>

      <div className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title">Entry, Exit &amp; Occupancy Over Time</h3>
            <span className="badge badge-ok">Measured</span>
          </div>
          <TimelineChart data={data.occupancyTimeline || []} height={210} />
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title">Late Arrival Distribution (vs Session Start)</h3>
            <span className="badge badge-ok">Measured</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, marginTop: 14 }}>
            <div className="stat-tile" style={{ textAlign: 'center', padding: 14 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: '#059669' }}>{data.lateArrivals?.onTime ?? 0}</div>
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>On Time (≤ 5m)</div>
            </div>
            <div className="stat-tile" style={{ textAlign: 'center', padding: 14 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: '#d97706' }}>{data.lateArrivals?.late5to15 ?? 0}</div>
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>5–15 min Late</div>
            </div>
            <div className="stat-tile" style={{ textAlign: 'center', padding: 14 }}>
              <div style={{ fontSize: 24, fontWeight: 700, color: '#e11d48' }}>{data.lateArrivals?.lateOver15 ?? 0}</div>
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>&gt; 15 min Late</div>
            </div>
          </div>

          <div className="stat-tile" style={{ marginTop: 16, padding: 12, fontSize: 12, color: 'var(--muted)' }}>
            <Info size={14} style={{ verticalAlign: 'middle', marginRight: 6, color: '#d97706' }} />
            <strong>Model Accuracy &amp; Liveness Validation:</strong> Unavailable until evaluated against a labeled campus benchmark dataset. Cosine match scores reflect embedding similarity, not calibrated statistical accuracy.
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title">Session Attendance History</h3>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Session</th><th>Subject</th><th>Status</th><th>Attended</th><th>Unknowns</th><th>Rate</th></tr>
              </thead>
              <tbody>
                {(data.sessionAttendance || []).map((s) => (
                  <tr key={s.id}>
                    <td className="mono">{s.label}</td>
                    <td>{s.subject}</td>
                    <td><span className="badge badge-neutral">{s.status}</span></td>
                    <td className="mono">{s.attended}/{s.total}</td>
                    <td className="mono">{s.unknowns}</td>
                    <td className="mono" style={{ fontWeight: 700 }}>{s.attendancePct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title">Camera Diagnostic Uptime Logs</h3>
          </div>
          {(data.cameraUptime || []).length === 0 ? (
            <div style={{ color: '#64748b', padding: 18 }}>No camera diagnostic checks logged yet. Run &quot;Test Connection&quot; on Live Cameras.</div>
          ) : (
            <table>
              <thead>
                <tr><th>Camera</th><th>Checks</th><th>Healthy</th><th>Avg TCP Latency</th></tr>
              </thead>
              <tbody>
                {data.cameraUptime.map((c) => (
                  <tr key={c.camera_role}>
                    <td><strong>{c.camera_role.toUpperCase()}</strong></td>
                    <td className="mono">{c.checks}</td>
                    <td className="mono">{c.healthy_checks}</td>
                    <td className="mono">{c.avg_latency_ms ? `${Math.round(c.avg_latency_ms)} ms` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}
