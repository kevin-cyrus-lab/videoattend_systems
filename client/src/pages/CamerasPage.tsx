import { useState } from 'react'
import { Activity, Camera, Play, RefreshCw, ShieldAlert, Square, Sun, Wifi } from 'lucide-react'
import { API_BASE, apiFetch, formatCampusTime } from '../api'
import type { CameraConfigItem, DiagnosticsReport, EnhancePreviewData } from '../types'

type Props = {
  token: string
  cameras: CameraConfigItem[]
  activeSession: { id: number; subject?: string; session_name?: string; period: number } | null
  ticket: string
  timezone: string
  canControl: boolean
  onRefresh: () => void
  onNavigate: (page: string) => void
}

export default function CamerasPage({ token, cameras, activeSession, ticket, timezone, canControl, onRefresh, onNavigate }: Props) {
  const [diagReport, setDiagReport] = useState<Record<string, DiagnosticsReport>>({})
  const [busyRole, setBusyRole] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [enhanceData, setEnhanceData] = useState<{ role: string; data: EnhancePreviewData } | null>(null)

  async function startCamera(role: string) {
    setBusyRole(role)
    setMsg('')
    try {
      const res = await apiFetch<{ ok: boolean; error?: string }>(`/cameras/${role}/start`, token, { method: 'POST', body: JSON.stringify({}) })
      setMsg(res.ok ? `${role.toUpperCase()} camera started` : `${role.toUpperCase()} camera failed: ${res.error}`)
      onRefresh()
    } catch (err) {
      setMsg(`Error starting ${role}: ${err instanceof Error ? err.message : 'Unknown error'}`)
    } finally {
      setBusyRole(null)
    }
  }

  async function stopCamera(role: string) {
    setBusyRole(role)
    try {
      await apiFetch(`/cameras/${role}/stop`, token, { method: 'POST' })
      setMsg(`${role.toUpperCase()} camera stopped`)
      onRefresh()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to stop camera')
    } finally {
      setBusyRole(null)
    }
  }

  async function runDiagnostics(role: string) {
    setBusyRole(`diag-${role}`)
    setMsg('')
    try {
      const report = await apiFetch<DiagnosticsReport>(`/cameras/${role}/diagnostics`, token, { method: 'POST' })
      setDiagReport((prev) => ({ ...prev, [role]: report }))
    } catch (err) {
      setDiagReport((prev) => ({
        ...prev,
        [role]: {
          overall_status: 'error',
          diagnosis_code: 'request_failed',
          recommendations: [err instanceof Error ? err.message : 'Diagnostics failed'],
        },
      }))
    } finally {
      setBusyRole(null)
    }
  }

  async function openEnhancePreview(role: string) {
    try {
      const data = await apiFetch<EnhancePreviewData>(`/cameras/${role}/enhance-preview`, token)
      setEnhanceData({ role, data })
    } catch (err) {
      setMsg(`Low-light calibration unavailable for ${role.toUpperCase()}: ${err instanceof Error ? err.message : 'No frame'}`)
    }
  }

  return (
    <div>
      {!activeSession && (
        <div className="panel" style={{ borderColor: '#fcd34d', background: '#fffbeb' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ color: '#b45309' }}>No Active Attendance Session</strong>
              <div style={{ color: '#78350f', fontSize: 12 }}>
                Cameras can preview video, but detections will NOT be saved to attendance until you start a session.
              </div>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => onNavigate('Sessions')}>
              Open Sessions &amp; Start
            </button>
          </div>
        </div>
      )}
      {msg && (
        <div className="panel" style={{ padding: '10px 14px', borderColor: '#818cf8', background: '#eef2ff' }}>
          {msg}
        </div>
      )}

      <div className="grid-2">
        {cameras.map((cam) => {
          const live = cam.live
          const isEntry = cam.role === 'entry'
          const isStreaming = live?.status === 'connected' || live?.status === 'test_mode'
          const diag = diagReport[cam.role]

          return (
            <div className="panel" key={cam.role} style={{ borderTop: `3px solid ${isEntry ? '#059669' : '#d97706'}` }}>
              <div className="panel-header">
                <div>
                  <div className="panel-title" style={{ fontSize: 16 }}>
                    <Camera size={17} />
                    <span>{cam.name}</span>
                    <span className={`badge ${isEntry ? 'badge-ok' : 'badge-warn'}`}>
                      {isEntry ? 'ENTRY CAMERA (IN)' : 'EXIT CAMERA (OUT)'}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 3 }}>
                    IP: {cam.ip_address} · {cam.masked_url}
                  </div>
                </div>

                <span className={`badge ${isStreaming ? 'badge-ok' : live?.status === 'reconnecting' ? 'badge-warn' : 'badge-err'}`}>
                  {live?.status || 'disconnected'}
                </span>
              </div>

              <div className="video-stage" style={{ marginBottom: 12 }}>
                {isStreaming && ticket ? (
                  <img src={`${API_BASE}/cameras/${cam.role}/stream?ticket=${encodeURIComponent(ticket)}`} alt={cam.name} />
                ) : (
                  <div style={{ textAlign: 'center', padding: 20, maxWidth: 420 }}>
                    <ShieldAlert size={26} color="#94a3b8" style={{ marginBottom: 8 }} />
                    <div style={{ fontWeight: 600, color: '#f8fafc' }}>
                      {live?.status === 'error' ? 'Camera Connection Error' : 'Camera Stream Disconnected'}
                    </div>
                    <div style={{ fontSize: 11, color: '#cbd5e1', marginTop: 4 }}>
                      {live?.last_error || 'Click Start Camera to connect or Test Connection to run network & RTSP diagnostics.'}
                    </div>
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 12 }}>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>CAPTURE / AI FPS</div>
                  <div className="mono" style={{ fontWeight: 700 }}>{live?.fps ?? 0} / {live?.processing_fps ?? 0}</div>
                </div>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>RESOLUTION</div>
                  <div className="mono" style={{ fontWeight: 700 }}>{live?.resolution || '—'}</div>
                </div>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>LAST FRAME</div>
                  <div className="mono" style={{ fontWeight: 700 }}>{formatCampusTime(live?.last_frame_at, timezone)}</div>
                </div>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>DETECTION / TRACKS</div>
                  <div className="mono" style={{ fontWeight: 700 }}>
                    {live?.faces_detected ?? 0} faces · {live?.tracks?.total_tracks ?? 0} tracks
                  </div>
                </div>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>RECONNECT STATE</div>
                  <div className="mono" style={{ fontWeight: 700 }}>
                    {live?.reconnect_attempts ? `Retry #${live.reconnect_attempts} (${live.next_retry_in_s}s)` : 'Stable'}
                  </div>
                </div>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>LIGHTING</div>
                  <div style={{ fontWeight: 700, color: live?.lighting_status === 'low_light' ? '#d97706' : '#059669' }}>
                    {live?.lighting_status || 'normal'} ({live?.mean_luma ?? 0})
                  </div>
                </div>
              </div>

              {canControl && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn btn-emerald" disabled={busyRole === cam.role} onClick={() => startCamera(cam.role)}>
                    {live?.running ? <RefreshCw size={13} /> : <Play size={13} />}
                    {live?.running ? 'Reconnect' : 'Start Camera'}
                  </button>
                  <button className="btn btn-danger" disabled={!live?.running || busyRole === cam.role} onClick={() => stopCamera(cam.role)}>
                    <Square size={13} /> Stop
                  </button>
                  <button className="btn" disabled={busyRole === `diag-${cam.role}`} onClick={() => runDiagnostics(cam.role)}>
                    <Wifi size={13} /> {busyRole === `diag-${cam.role}` ? 'Testing...' : 'Test Connection'}
                  </button>
                  <button className="btn" disabled={!isStreaming} onClick={() => openEnhancePreview(cam.role)}>
                    <Sun size={13} /> Low-Light Calibration
                  </button>
                </div>
              )}

              {diag && (
                <div style={{ marginTop: 12, padding: 12, background: 'var(--surface-2)', border: '1px solid var(--border-strong)', borderRadius: 8, fontSize: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                    <strong><Activity size={13} style={{ verticalAlign: 'middle' }} /> Network &amp; RTSP Diagnostics</strong>
                    <span className={`badge ${diag.overall_status === 'healthy' ? 'badge-ok' : 'badge-err'}`}>
                      {diag.diagnosis_code || diag.overall_status}
                    </span>
                  </div>
                  {diag.subnet_analysis?.note && (
                    <div style={{ color: 'var(--muted)', marginBottom: 6 }}>{diag.subnet_analysis.note}</div>
                  )}
                  {diag.tcp_check?.detail && (
                    <div className="mono" style={{ fontSize: 11, color: diag.tcp_check.reachable ? '#047857' : '#be123c' }}>
                      TCP 554: {diag.tcp_check.detail}
                    </div>
                  )}
                  {diag.rtsp_check?.detail && (
                    <div className="mono" style={{ fontSize: 11, color: diag.rtsp_check.ok ? '#047857' : '#b45309', marginTop: 3 }}>
                      RTSP: {diag.rtsp_check.detail}
                    </div>
                  )}
                  {diag.decoder_check?.detail && (
                    <div className="mono" style={{ fontSize: 11, color: diag.decoder_check.ok ? '#047857' : '#be123c', marginTop: 3 }}>
                      Decoder: {diag.decoder_check.detail}
                    </div>
                  )}
                  {Array.isArray(diag.recommendations) && diag.recommendations.length > 0 && (
                    <ul style={{ margin: '8px 0 0 16px', padding: 0, color: 'var(--muted)' }}>
                      {diag.recommendations.map((rec, i) => <li key={i}>{rec}</li>)}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {enhanceData && (
        <div className="modal-backdrop" onClick={() => setEnhanceData(null)}>
          <div className="modal-box" style={{ maxWidth: 780 }} onClick={(e) => e.stopPropagation()}>
            <div className="panel-header">
              <h3 className="panel-title">Low-Light Calibration ({enhanceData.role.toUpperCase()} Camera)</h3>
              <button className="btn btn-sm" onClick={() => setEnhanceData(null)}>Close</button>
            </div>
            <div style={{ marginBottom: 10, fontSize: 12, color: 'var(--muted)' }}>
              Mean Luma: <strong className="mono">{enhanceData.data.luma}</strong> · Status: <strong>{enhanceData.data.lighting_status}</strong> · Auto-enhance active: <strong>{enhanceData.data.would_auto_enhance ? 'Yes' : 'No (normal lighting)'}</strong>
            </div>
            <div className="grid-2">
              <div>
                <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4, fontWeight: 700 }}>ORIGINAL FRAME</div>
                <img src={`data:image/jpeg;base64,${enhanceData.data.original_b64}`} style={{ width: '100%', borderRadius: 8 }} alt="Original frame" />
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4, fontWeight: 700 }}>CLAHE / GAMMA ENHANCED</div>
                <img src={`data:image/jpeg;base64,${enhanceData.data.enhanced_b64}`} style={{ width: '100%', borderRadius: 8 }} alt="Enhanced frame" />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
