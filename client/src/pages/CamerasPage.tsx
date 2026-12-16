import { useState } from 'react'
import { Activity, Camera, Cpu, Play, Plus, Radar, RefreshCw, ShieldAlert, Square, Sun, Trash2, Wifi } from 'lucide-react'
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

const CHECK_LABELS: Array<[string, string]> = [
  ['network_reachability', '1. Network Reachability'],
  ['tcp_port', '2. TCP Port Test'],
  ['rtsp_auth', '3. RTSP Authentication'],
  ['rtsp_describe', '4. RTSP DESCRIBE'],
  ['codec_detection', '5. Codec Detection'],
  ['ffmpeg_decoder', '6. FFmpeg Decoder'],
  ['frame_decode', '7. Frame Decoding'],
  ['frame_freshness', '8. Frame Freshness'],
  ['capture_fps', '9. Capture FPS'],
]

export default function CamerasPage({ token, cameras, activeSession, ticket, timezone, canControl, onRefresh, onNavigate }: Props) {
  const [diagReport, setDiagReport] = useState<Record<string, DiagnosticsReport>>({})
  const [busyRole, setBusyRole] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [enhanceData, setEnhanceData] = useState<{ role: string; data: EnhancePreviewData } | null>(null)
  const [showAddCam, setShowAddCam] = useState(false)
  const [discoveryResult, setDiscoveryResult] = useState<{ count: number; note: string; devices: Array<{ ip_address: string; onvif_endpoint: string }> } | null>(null)
  const [newCam, setNewCam] = useState({
    name: '',
    manufacturer: 'Campus IP CCTV',
    model: 'H.264/H.265 IPC',
    role: 'corridor',
    ip_address: '',
    management_ip: '',
    port: '554',
    stream_path: '/stream1',
    substream_path: '/stream2',
    username: '',
    password: '',
    subnet_mask: '255.255.255.0',
    gateway: '',
    transport: 'tcp',
    physical_location: 'Block A • Corridor',
    recording_policy: 'event',
  })

  async function discoverOnvif() {
    setBusyRole('discover')
    setMsg('')
    try {
      const r = await apiFetch<{ ok: boolean; count: number; note: string; devices: Array<{ ip_address: string; onvif_endpoint: string }> }>(
        '/cameras/discover',
        token,
        { method: 'POST' }
      )
      setDiscoveryResult(r)
      setMsg(r.count > 0 ? `Discovered ${r.count} ONVIF camera(s) on LAN.` : r.note)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'ONVIF discovery failed')
    } finally {
      setBusyRole(null)
    }
  }

  async function probeOnvif(uid: string) {
    setBusyRole(`onvif-${uid}`)
    try {
      const r = await apiFetch<{ supported: boolean; detail: string }>(`/cameras/${encodeURIComponent(uid)}/onvif-probe`, token, { method: 'POST' })
      setMsg(`${uid.toUpperCase()} ONVIF: ${r.detail}`)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'ONVIF probe failed')
    } finally {
      setBusyRole(null)
    }
  }

  async function createCamera() {
    setBusyRole('create')
    setMsg('')
    try {
      await apiFetch('/cameras', token, {
        method: 'POST',
        body: JSON.stringify({ ...newCam, port: Number(newCam.port) }),
      })
      setShowAddCam(false)
      setNewCam({ ...newCam, name: '', ip_address: '', management_ip: '', username: '', password: '' })
      setMsg('Registered new camera cleanly.')
      onRefresh()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Failed to register camera')
    } finally {
      setBusyRole(null)
    }
  }

  async function deleteCustomCamera(uid: string) {
    await apiFetch(`/cameras/${encodeURIComponent(uid)}`, token, { method: 'DELETE' })
    setMsg(`Removed camera ${uid}`)
    onRefresh()
  }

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

  async function runDiagnostics(role: string, scope: 'all' | 'network' | 'rtsp' | 'decoder' = 'all') {
    setBusyRole(`diag-${role}-${scope}`)
    setMsg('')
    try {
      const report = await apiFetch<DiagnosticsReport>(`/cameras/${role}/diagnostics`, token, {
        method: 'POST',
        body: JSON.stringify({ scope }),
      })
      setDiagReport((prev) => ({ ...prev, [role]: report }))
    } catch (err) {
      setDiagReport((prev) => ({
        ...prev,
        [role]: {
          overall_status: 'error',
          overall_state: 'rtsp_unavailable',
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

  function stateBadgeClass(st: string) {
    if (st === 'connected' || st === 'test_mode') return 'badge-ok'
    if (st === 'connecting' || st === 'reconnecting' || st === 'stream_unstable') return 'badge-warn'
    if (st === 'disconnected') return 'badge-neutral'
    return 'badge-err'
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Camera Management &amp; Hardware Diagnostics</h2>
          <p className="page-sub">
            Central registry for doorway Entry/Exit attendance cameras, corridors, labs, ONVIF probing, and RTSP codec diagnostics.
          </p>
        </div>
        {canControl && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-sm" disabled={busyRole === 'discover'} onClick={() => void discoverOnvif()}>
              <Radar size={13} /> {busyRole === 'discover' ? 'Scanning LAN…' : 'ONVIF WS-Discovery'}
            </button>
            <button className="btn btn-sm btn-primary" onClick={() => setShowAddCam(true)}>
              <Plus size={13} /> Register New Camera
            </button>
          </div>
        )}
      </div>

      {!activeSession && (
        <div className="panel" style={{ borderColor: 'rgba(245,158,11,0.42)', background: 'var(--amber-bg)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ color: '#fbbf24' }}>No Active Attendance Session</strong>
              <div style={{ color: '#cbd5e1', fontSize: 12 }}>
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
        <div className="panel" style={{ padding: '10px 14px', borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' }}>
          {msg}
        </div>
      )}
      {discoveryResult && discoveryResult.devices.length > 0 && (
        <div className="panel">
          <div className="panel-header"><h3 className="panel-title">Discovered ONVIF Devices</h3></div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {discoveryResult.devices.map((d) => (
              <button
                key={d.ip_address}
                className="btn btn-sm"
                onClick={() => {
                  setNewCam((prev) => ({ ...prev, ip_address: d.ip_address, management_ip: d.ip_address, name: `Camera ${d.ip_address}` }))
                  setShowAddCam(true)
                }}
              >
                <Plus size={12} /> Use {d.ip_address} ({d.onvif_endpoint})
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid-2">
        {cameras.map((cam) => {
          const uid = cam.camera_uid || cam.role
          const live = cam.live
          const isEntry = cam.role === 'entry'
          const isExit = cam.role === 'exit'
          const isStreaming = live?.status === 'connected' || live?.status === 'test_mode'
          const displayState = live?.diagnostic_state || live?.status || 'disconnected'
          const diag = diagReport[uid] || diagReport[cam.role]

          return (
            <div className="panel" key={uid} style={{ borderTop: `3px solid ${isEntry ? '#10b981' : isExit ? '#f59e0b' : '#3b82f6'}` }}>
              <div className="panel-header">
                <div>
                  <div className="panel-title" style={{ fontSize: 15 }}>
                    <Camera size={16} />
                    <span>{cam.name}</span>
                    <span className={`badge ${isEntry ? 'badge-ok' : isExit ? 'badge-warn' : 'badge-info'}`}>
                      {isEntry ? 'ENTRY CAMERA (IN)' : isExit ? 'EXIT CAMERA (OUT)' : cam.role.toUpperCase()}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 3 }}>
                    RTSP: {cam.masked_url} · {(cam.transport || 'tcp').toUpperCase()}
                    {cam.management_ip ? ` · Mgmt IP: ${cam.management_ip}` : ''}
                  </div>
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', marginTop: 2 }}>
                    Subnet: {cam.subnet_mask || '255.255.255.0'} · Gateway: {cam.gateway || '—'} · {cam.physical_location || cam.building_name || 'Campus'}
                  </div>
                </div>

                <span className={`badge ${stateBadgeClass(displayState)}`}>
                  {displayState}
                </span>
              </div>

              <div className="video-stage" style={{ marginBottom: 12 }}>
                {isStreaming && ticket ? (
                  <img src={`${API_BASE}/cameras/${encodeURIComponent(uid)}/stream?ticket=${encodeURIComponent(ticket)}`} alt={cam.name} />
                ) : (
                  <div style={{ textAlign: 'center', padding: 20, maxWidth: 440 }}>
                    <ShieldAlert size={26} color="#94a3b8" style={{ marginBottom: 8 }} />
                    <div style={{ fontWeight: 600, color: '#f8fafc' }}>
                      {displayState === 'disconnected' ? 'Camera Stream Disconnected' : `State: ${displayState.replaceAll('_', ' ')}`}
                    </div>
                    <div style={{ fontSize: 11, color: '#cbd5e1', marginTop: 4 }}>
                      {live?.last_error || 'Click Start / Reconnect or run Network / RTSP / Decoder diagnostics below.'}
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
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>RESOLUTION / CODEC</div>
                  <div className="mono" style={{ fontWeight: 700 }}>
                    {live?.resolution || '—'}{live?.codec_detected ? ` (${live.codec_detected})` : ''}
                  </div>
                </div>
                <div className="stat-tile">
                  <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>LAST FRAME / FRESH</div>
                  <div className="mono" style={{ fontWeight: 700 }}>
                    {formatCampusTime(live?.last_frame_at, timezone)}
                    {live?.frame_freshness_ms !== null && live?.frame_freshness_ms !== undefined ? ` (${Math.round(live.frame_freshness_ms)}ms)` : ''}
                  </div>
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
                  <div style={{ fontWeight: 700, color: live?.lighting_status === 'low_light' ? '#fbbf24' : '#34d399' }}>
                    {live?.lighting_status || 'normal'} ({live?.mean_luma ?? 0})
                  </div>
                </div>
              </div>

              {canControl && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button className="btn btn-emerald btn-sm" disabled={busyRole === uid} onClick={() => startCamera(uid)}>
                    {live?.running ? <RefreshCw size={12} /> : <Play size={12} />}
                    {live?.running ? 'Reconnect' : 'Start Camera'}
                  </button>
                  <button className="btn btn-danger btn-sm" disabled={!live?.running || busyRole === uid} onClick={() => stopCamera(uid)}>
                    <Square size={12} /> Stop Camera
                  </button>
                  <button className="btn btn-sm" disabled={busyRole === `diag-${uid}-network`} onClick={() => runDiagnostics(uid, 'network')}>
                    <Wifi size={12} /> {busyRole === `diag-${uid}-network` ? 'Testing...' : 'Test Network'}
                  </button>
                  <button className="btn btn-sm" disabled={busyRole === `diag-${uid}-rtsp`} onClick={() => runDiagnostics(uid, 'rtsp')}>
                    <Activity size={12} /> {busyRole === `diag-${uid}-rtsp` ? 'Testing...' : 'Test RTSP'}
                  </button>
                  <button className="btn btn-sm" disabled={busyRole === `diag-${uid}-decoder`} onClick={() => runDiagnostics(uid, 'decoder')}>
                    <Cpu size={12} /> {busyRole === `diag-${uid}-decoder` ? 'Testing...' : 'Test Decoder'}
                  </button>
                  <button className="btn btn-sm" disabled={busyRole === `onvif-${uid}`} onClick={() => void probeOnvif(uid)}>
                    <Radar size={12} /> ONVIF
                  </button>
                  <button className="btn btn-sm" disabled={!isStreaming} onClick={() => openEnhancePreview(uid)}>
                    <Sun size={12} /> Low-Light
                  </button>
                  {!['entry', 'exit'].includes(uid) && (
                    <button className="btn btn-sm btn-danger" onClick={() => void deleteCustomCamera(uid)} title="Remove custom camera">
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              )}

              {diag && (
                <div style={{ marginTop: 12, padding: 12, background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 6, fontSize: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
                    <strong><Activity size={13} style={{ verticalAlign: 'middle' }} /> Diagnostic Report ({diag.scope || 'all'})</strong>
                    <span className={`badge ${diag.overall_status === 'healthy' ? 'badge-ok' : 'badge-err'}`}>
                      {diag.overall_state || diag.diagnosis_code || diag.overall_status}
                    </span>
                  </div>

                  {diag.subnet_analysis && (
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 8 }}>
                      <div>{diag.subnet_analysis.note}</div>
                      {diag.subnet_analysis.local_interfaces && diag.subnet_analysis.local_interfaces.length > 0 && (
                        <div className="mono" style={{ marginTop: 2, color: 'var(--dim)' }}>
                          Host Interfaces checked automatically ({diag.subnet_analysis.routing_mode})
                        </div>
                      )}
                    </div>
                  )}

                  {diag.checks && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 4 }}>
                      {CHECK_LABELS.map(([key, label]) => {
                        const item = diag.checks?.[key]
                        if (!item) return null
                        return (
                          <div key={key} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '5px 7px', borderRadius: 4, background: 'var(--surface)', border: '1px solid var(--border)' }}>
                            <span style={{ fontWeight: 600, fontSize: 11 }}>{label}</span>
                            <span className="mono" style={{ fontSize: 11, color: item.ok ? '#34d399' : '#f87171', textAlign: 'right' }}>
                              {item.ok ? 'PASS' : 'FAIL'} · {item.detail}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {diag.ffmpeg && (
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', marginTop: 8 }}>
                      OpenCV {diag.ffmpeg.opencv_version} · FFmpeg Backend: {diag.ffmpeg.opencv_ffmpeg_available ? 'YES' : 'NO'} · CLI: {diag.ffmpeg.ffmpeg_cli_available ? 'YES' : 'Not installed'}
                    </div>
                  )}

                  {Array.isArray(diag.recommendations) && diag.recommendations.length > 0 && (
                    <ul style={{ margin: '8px 0 0 16px', padding: 0, color: 'var(--muted)', fontSize: 11 }}>
                      {diag.recommendations.map((rec, i) => <li key={i}>{rec}</li>)}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {showAddCam && (
        <div className="modal-backdrop" onClick={() => setShowAddCam(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Register Campus Camera</h3>
            <div className="grid-2">
              <div>
                <label className="field-label">Camera Name</label>
                <input value={newCam.name} onChange={(e) => setNewCam({ ...newCam, name: e.target.value })} placeholder="Block A Corridor North" />
              </div>
              <div>
                <label className="field-label">Role</label>
                <select value={newCam.role} onChange={(e) => setNewCam({ ...newCam, role: e.target.value })}>
                  <option value="classroom">Classroom</option>
                  <option value="corridor">Corridor</option>
                  <option value="laboratory">Laboratory</option>
                  <option value="library">Library</option>
                  <option value="common_area">Common Area</option>
                  <option value="parking">Parking</option>
                  <option value="other">Other</option>
                </select>
              </div>
            </div>
            <div className="grid-3">
              <div>
                <label className="field-label">RTSP IP Address</label>
                <input value={newCam.ip_address} onChange={(e) => setNewCam({ ...newCam, ip_address: e.target.value })} placeholder="172.33.15.103" />
              </div>
              <div>
                <label className="field-label">RTSP Port</label>
                <input value={newCam.port} onChange={(e) => setNewCam({ ...newCam, port: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Management Web IP</label>
                <input value={newCam.management_ip} onChange={(e) => setNewCam({ ...newCam, management_ip: e.target.value })} placeholder="192.168.1.245" />
              </div>
            </div>
            <div className="grid-2">
              <div>
                <label className="field-label">Main Stream Path</label>
                <input value={newCam.stream_path} onChange={(e) => setNewCam({ ...newCam, stream_path: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Substream Path</label>
                <input value={newCam.substream_path} onChange={(e) => setNewCam({ ...newCam, substream_path: e.target.value })} />
              </div>
            </div>
            <div className="grid-2">
              <div>
                <label className="field-label">RTSP Username (Encrypted)</label>
                <input value={newCam.username} onChange={(e) => setNewCam({ ...newCam, username: e.target.value })} />
              </div>
              <div>
                <label className="field-label">RTSP Password (Encrypted)</label>
                <input type="password" value={newCam.password} onChange={(e) => setNewCam({ ...newCam, password: e.target.value })} />
              </div>
            </div>
            <div className="grid-2">
              <div>
                <label className="field-label">Physical Location</label>
                <input value={newCam.physical_location} onChange={(e) => setNewCam({ ...newCam, physical_location: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Recording Policy</label>
                <select value={newCam.recording_policy} onChange={(e) => setNewCam({ ...newCam, recording_policy: e.target.value })}>
                  <option value="event">Event Clips Only</option>
                  <option value="continuous">Continuous Ring Buffer</option>
                  <option value="none">Live Stream Only</option>
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button className="btn" onClick={() => setShowAddCam(false)}>Cancel</button>
              <button className="btn btn-primary" disabled={!newCam.name || !newCam.ip_address} onClick={() => void createCamera()}>
                Save &amp; Sync Camera
              </button>
            </div>
          </div>
        </div>
      )}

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
