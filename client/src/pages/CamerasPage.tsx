import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  Camera,
  CheckSquare,
  Cpu,
  History,
  Play,
  Plus,
  Radar,
  RefreshCw,
  Search,
  ShieldAlert,
  Square,
  Sun,
  Trash2,
  Wifi,
} from 'lucide-react'
import { API_BASE, apiFetch, formatCampusDateTime, formatCampusTime } from '../api'
import { AlertBanner, EmptyState, ModalDialog, PageHeader, StatusBadge } from '../components/ui'
import type { CameraConfigItem, CameraGroupItem, DiagnosticsReport, EnhancePreviewData } from '../types'

type Props = {
  token: string
  cameras: CameraConfigItem[]
  activeSession: { id: number; subject?: string; session_name?: string; period: number } | null
  ticket: string
  timezone: string
  canControl: boolean
  canManage?: boolean
  onRefresh: () => void
  onNavigate: (page: string) => void
}

type HealthHistoryResponse = {
  camera_uid: string
  checks: number
  healthyChecks: number
  uptimePct: number | null
  avgLatencyMs: number
  lastHealthyAt: string | null
  logs: Array<{ id: number; status: string; latency_ms: number; error_message?: string; recorded_at: string }>
}

const CHECK_LABELS: Array<[string, string]> = [
  ['network_reachability', '1. Network Reachability'],
  ['tcp_port', '2. TCP Port Test'],
  ['rtsp_auth', '3. RTSP Authentication'],
  ['rtsp_describe', '4. RTSP DESCRIBE'],
  ['rtsp_setup_play', '4b. RTSP SETUP / PLAY'],
  ['codec_detection', '5. Codec Detection'],
  ['ffmpeg_decoder', '6. FFmpeg Decoder'],
  ['frame_decode', '7. Frame Decoding'],
  ['frame_freshness', '8. Frame Freshness'],
  ['capture_fps', '9. Capture FPS'],
]

export default function CamerasPage({
  token,
  cameras,
  activeSession,
  ticket,
  timezone,
  canControl,
  canManage = false,
  onRefresh,
  onNavigate,
}: Props) {
  const [diagReport, setDiagReport] = useState<Record<string, DiagnosticsReport>>({})
  const [busyRole, setBusyRole] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [enhanceData, setEnhanceData] = useState<{ role: string; data: EnhancePreviewData } | null>(null)
  const [showAddCam, setShowAddCam] = useState(false)
  const [discoveryResult, setDiscoveryResult] = useState<{ count: number; note: string; devices: Array<{ ip_address: string; onvif_endpoint: string }> } | null>(null)

  // Inventory filter, sort, bulk selection & health history
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [roleFilter, setRoleFilter] = useState('all')
  const [buildingFilter, setBuildingFilter] = useState('all')
  const [sortBy, setSortBy] = useState<'name' | 'ip_address' | 'role'>('name')
  const [selectedUids, setSelectedUids] = useState<string[]>([])
  const [groups, setGroups] = useState<CameraGroupItem[]>([])
  const [rooms, setRooms] = useState<Array<{ id: number; code: string; name: string }>>([])
  const [bulkGroupId, setBulkGroupId] = useState('')
  const [healthHistory, setHealthHistory] = useState<HealthHistoryResponse | null>(null)

  const [newCam, setNewCam] = useState({
    name: '',
    manufacturer: 'Campus IP CCTV',
    model: 'H.264/H.265 IPC',
    role: 'entry',
    room_id: '2',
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
    physical_location: 'Block A • Classroom 102',
    recording_policy: 'event',
  })

  const loadGroups = useCallback(async () => {
    try {
      const [gRes, hRes] = await Promise.all([
        apiFetch<{ groups: CameraGroupItem[] }>('/camera-groups', token),
        apiFetch<{ rooms: Array<{ id: number; code: string; name: string }> }>('/campus/hierarchy', token).catch(() => ({ rooms: [] })),
      ])
      setGroups(gRes.groups || [])
      setRooms(hRes.rooms || [])
    } catch {
      // ignore
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void loadGroups() }, 0)
    return () => clearTimeout(t)
  }, [loadGroups])

  const buildings = useMemo(() => {
    const set = new Set<string>()
    cameras.forEach((c) => { if (c.building_name) set.add(c.building_name) })
    return Array.from(set)
  }, [cameras])

  const filteredCameras = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = cameras.filter((cam) => {
      const st = cam.live?.status || 'disconnected'
      if (statusFilter === 'connected' && st !== 'connected' && st !== 'test_mode') return false
      if (statusFilter === 'disconnected' && st !== 'disconnected') return false
      if (statusFilter === 'error' && ['connected', 'test_mode', 'disconnected'].includes(st)) return false
      if (roleFilter !== 'all' && cam.role !== roleFilter) return false
      if (buildingFilter !== 'all' && cam.building_name !== buildingFilter) return false
      if (q) {
        return (
          cam.name.toLowerCase().includes(q) ||
          cam.ip_address.toLowerCase().includes(q) ||
          cam.role.toLowerCase().includes(q) ||
          (cam.physical_location || '').toLowerCase().includes(q)
        )
      }
      return true
    })
    return [...list].sort((a, b) => String(a[sortBy] || '').localeCompare(String(b[sortBy] || '')))
  }, [cameras, search, statusFilter, roleFilter, buildingFilter, sortBy])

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

  async function openHealthHistory(uid: string) {
    try {
      const res = await apiFetch<HealthHistoryResponse>(`/cameras/${encodeURIComponent(uid)}/health-history`, token)
      setHealthHistory(res)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Unable to load health history')
    }
  }

  async function runBulkAction(action: 'enable' | 'disable' | 'add_to_group' | 'test_connection') {
    if (selectedUids.length === 0) return
    setBusyRole(`bulk-${action}`)
    setMsg('')
    try {
      const r = await apiFetch<{ ok: boolean; count?: number; results?: Array<{ camera_uid: string; ok: boolean; state: string }> }>(
        '/cameras/bulk-action',
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            action,
            camera_uids: selectedUids,
            group_id: action === 'add_to_group' ? Number(bulkGroupId) : undefined,
          }),
        }
      )
      if (action === 'test_connection' && r.results) {
        setMsg(`Batch network test complete: ${r.results.map((x) => `${x.camera_uid}=${x.state}`).join(', ')}`)
      } else {
        setMsg(`Bulk "${action}" applied to ${r.count ?? selectedUids.length} camera(s).`)
        setSelectedUids([])
      }
      onRefresh()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Bulk action failed')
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
        body: JSON.stringify({ ...newCam, port: Number(newCam.port), room_id: Number(newCam.room_id || 1) }),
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
      const res = await apiFetch<{ ok: boolean; error?: string }>(`/cameras/${encodeURIComponent(role)}/start`, token, { method: 'POST', body: JSON.stringify({}) })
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
      await apiFetch(`/cameras/${encodeURIComponent(role)}/stop`, token, { method: 'POST' })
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
      const report = await apiFetch<DiagnosticsReport>(`/cameras/${encodeURIComponent(role)}/diagnostics`, token, {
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
      const data = await apiFetch<EnhancePreviewData>(`/cameras/${encodeURIComponent(role)}/enhance-preview`, token)
      setEnhanceData({ role, data })
    } catch (err) {
      setMsg(`Low-light calibration unavailable for ${role.toUpperCase()}: ${err instanceof Error ? err.message : 'No frame'}`)
    }
  }

  function stateTone(st: string): 'ok' | 'warn' | 'neutral' | 'err' {
    if (st === 'connected' || st === 'test_mode') return 'ok'
    if (st === 'connecting' || st === 'reconnecting' || st === 'stream_unstable') return 'warn'
    if (st === 'disconnected') return 'neutral'
    return 'err'
  }

  function toggleSelect(uid: string) {
    setSelectedUids((prev) => (prev.includes(uid) ? prev.filter((x) => x !== uid) : [...prev, uid]))
  }

  return (
    <div>
      <PageHeader
        breadcrumb="Operations"
        title="Camera Inventory &amp; Diagnostics"
        subtitle="Manage doorway Entry/Exit cameras and multi-building feeds, run non-invasive RTSP/decoder checks, and inspect health history."
        actions={
          canControl && (
            <>
              <button className="btn btn-sm" disabled={busyRole === 'discover'} onClick={() => void discoverOnvif()}>
                <Radar size={13} /> {busyRole === 'discover' ? 'Scanning LAN…' : 'ONVIF Discovery'}
              </button>
              <button className="btn btn-sm btn-primary" onClick={() => setShowAddCam(true)}>
                <Plus size={13} /> Register Camera
              </button>
            </>
          )
        }
      />

      {!activeSession && (
        <AlertBanner
          tone="warn"
          title="No Active Attendance Session"
          action={<button className="btn btn-primary btn-sm" onClick={() => onNavigate('Sessions')}>Open Sessions &amp; Start</button>}
        >
          Cameras can preview video, but detections will NOT be saved to attendance until you start a session.
        </AlertBanner>
      )}
      {msg && <AlertBanner tone="info">{msg}</AlertBanner>}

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
                <Plus size={12} /> Use {d.ip_address}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Search, Filters & Safe Bulk Camera Operations Bar */}
      <div className="panel" style={{ padding: '10px 14px' }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ position: 'relative', flex: '1 1 200px' }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--dim)' }} />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search cameras by name, IP, location…"
              style={{ paddingLeft: 28 }}
            />
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: 145 }}>
            <option value="all">All Statuses</option>
            <option value="connected">Online</option>
            <option value="disconnected">Disconnected</option>
            <option value="error">Error / Unstable</option>
          </select>
          <select value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} style={{ width: 140 }}>
            <option value="all">All Roles</option>
            <option value="entry">Entry</option>
            <option value="exit">Exit</option>
            <option value="corridor">Corridor</option>
            <option value="classroom">Classroom</option>
            <option value="laboratory">Laboratory</option>
          </select>
          <select value={buildingFilter} onChange={(e) => setBuildingFilter(e.target.value)} style={{ width: 165 }}>
            <option value="all">All Buildings</option>
            {buildings.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
          <select value={sortBy} onChange={(e) => setSortBy(e.target.value as 'name' | 'ip_address' | 'role')} style={{ width: 130 }}>
            <option value="name">Sort: Name</option>
            <option value="ip_address">Sort: IP</option>
            <option value="role">Sort: Role</option>
          </select>
        </div>

        {selectedUids.length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
            <span className="badge badge-info"><CheckSquare size={12} /> {selectedUids.length} selected</span>
            <button className="btn btn-sm" disabled={busyRole === 'bulk-test_connection'} onClick={() => void runBulkAction('test_connection')}>
              <Wifi size={12} /> Batch Test Network
            </button>
            {canManage && (
              <>
                <button className="btn btn-sm btn-emerald" onClick={() => void runBulkAction('enable')}>Enable</button>
                <button className="btn btn-sm" onClick={() => void runBulkAction('disable')}>Disable</button>
                <select value={bulkGroupId} onChange={(e) => setBulkGroupId(e.target.value)} style={{ width: 185 }}>
                  <option value="">Assign to Group…</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
                <button className="btn btn-sm btn-primary" disabled={!bulkGroupId} onClick={() => void runBulkAction('add_to_group')}>
                  Add to Group
                </button>
              </>
            )}
            <button className="btn btn-sm" onClick={() => setSelectedUids([])}>Clear Selection</button>
          </div>
        )}
      </div>

      {filteredCameras.length === 0 ? (
        <div className="card">
          <EmptyState title="No matching cameras" description="Reset search or role filters to view configured campus cameras." />
        </div>
      ) : (
        <div className="grid-2">
          {filteredCameras.map((cam) => {
            const uid = cam.camera_uid || cam.role
            const live = cam.live
            const isEntry = cam.role === 'entry'
            const isExit = cam.role === 'exit'
            const isStreaming = live?.status === 'connected' || live?.status === 'test_mode'
            const displayState = live?.diagnostic_state || live?.status || 'disconnected'
            const diag = diagReport[uid] || diagReport[cam.role]
            const checked = selectedUids.includes(uid)

            return (
              <div className="panel" key={uid} style={{ borderTop: `3px solid ${isEntry ? '#10b981' : isExit ? '#f59e0b' : '#3b82f6'}` }}>
                <div className="panel-header">
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(uid)}
                      style={{ width: 15, marginTop: 3 }}
                      aria-label={`Select ${cam.name}`}
                    />
                    <div>
                      <div className="panel-title" style={{ fontSize: 15 }}>
                        <Camera size={16} />
                        <span>{cam.name}</span>
                        <StatusBadge
                          label={isEntry ? 'ENTRY (IN)' : isExit ? 'EXIT (OUT)' : cam.role.toUpperCase()}
                          tone={isEntry ? 'ok' : isExit ? 'warn' : 'accent'}
                        />
                        {!cam.enabled && <StatusBadge label="DISABLED" tone="neutral" />}
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 3 }}>
                        RTSP: {cam.masked_url} · {(cam.transport || 'tcp').toUpperCase()}
                        {cam.management_ip ? ` · Mgmt IP: ${cam.management_ip}` : ''}
                      </div>
                      <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', marginTop: 2 }}>
                        Subnet: {cam.subnet_mask || '255.255.255.0'} · Gateway: {cam.gateway || '—'} · {cam.physical_location || cam.building_name || 'Campus'}
                      </div>
                    </div>
                  </div>

                  <StatusBadge label={displayState} tone={stateTone(displayState)} />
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
                        {live?.last_error || 'Click Start Camera or run non-invasive Network / RTSP / Decoder diagnostics below.'}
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
                    <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>DECODE / P95 / DROPS</div>
                    <div className="mono" style={{ fontWeight: 700 }}>
                      {live?.decode_ms ?? 0}ms / {live?.p95_decode_ms ?? 0}ms · {live?.dropped_frames ?? 0}
                    </div>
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
                    <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>VIEWERS / PROFILE</div>
                    <div className="mono" style={{ fontWeight: 700 }}>
                      {live?.active_consumers ?? 0} relay · {live?.connection_profile || 'low_latency'}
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
                  <div className="stat-tile">
                    <div style={{ fontSize: 10, color: 'var(--dim)', fontWeight: 700 }}>DECODER / CONNECT</div>
                    <div className="mono" style={{ fontWeight: 700 }}>
                      {live?.hw_accel_active ? 'HW' : 'FFmpeg SW'}{live?.first_frame_ms ? ` · ${live.first_frame_ms}ms` : ''}
                    </div>
                  </div>
                </div>

                {canControl && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button className="btn btn-emerald btn-sm" disabled={busyRole === uid} onClick={() => void startCamera(uid)}>
                      {live?.running ? <RefreshCw size={12} /> : <Play size={12} />}
                      {live?.running ? 'Reconnect' : 'Start Camera'}
                    </button>
                    <button className="btn btn-danger btn-sm" disabled={!live?.running || busyRole === uid} onClick={() => void stopCamera(uid)}>
                      <Square size={12} /> Stop Camera
                    </button>
                    <button className="btn btn-sm" disabled={busyRole === `diag-${uid}-network`} onClick={() => void runDiagnostics(uid, 'network')}>
                      <Wifi size={12} /> {busyRole === `diag-${uid}-network` ? 'Testing…' : 'Test Network'}
                    </button>
                    <button className="btn btn-sm" disabled={busyRole === `diag-${uid}-rtsp`} onClick={() => void runDiagnostics(uid, 'rtsp')}>
                      <Activity size={12} /> {busyRole === `diag-${uid}-rtsp` ? 'Testing…' : 'Test RTSP'}
                    </button>
                    <button className="btn btn-sm" disabled={busyRole === `diag-${uid}-decoder`} onClick={() => void runDiagnostics(uid, 'decoder')}>
                      <Cpu size={12} /> {busyRole === `diag-${uid}-decoder` ? 'Testing…' : 'Test Decoder'}
                    </button>
                    <button className="btn btn-sm" disabled={busyRole === `onvif-${uid}`} onClick={() => void probeOnvif(uid)}>
                      <Radar size={12} /> ONVIF
                    </button>
                    <button className="btn btn-sm" onClick={() => void openHealthHistory(uid)}>
                      <History size={12} /> Health History
                    </button>
                    <button className="btn btn-sm" disabled={!isStreaming} onClick={() => void openEnhancePreview(uid)}>
                      <Sun size={12} /> Low-Light
                    </button>
                    {!['entry', 'exit'].includes(uid) && canManage && (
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
                      <StatusBadge label={diag.overall_state || diag.diagnosis_code || diag.overall_status} tone={diag.overall_status === 'healthy' ? 'ok' : 'err'} />
                    </div>

                    {diag.subnet_analysis && (
                      <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 8 }}>
                        <div>{diag.subnet_analysis.note}</div>
                        {diag.subnet_analysis.local_interfaces && diag.subnet_analysis.local_interfaces.length > 0 && (
                          <div className="mono" style={{ marginTop: 2, color: 'var(--dim)' }}>
                            Host Interfaces checked automatically ({diag.subnet_analysis.routing_mode})
                          </div>
                        )}
                        {Array.isArray(diag.subnet_analysis.warnings) && diag.subnet_analysis.warnings.length > 0 && (
                          <div style={{ marginTop: 6, padding: '6px 8px', background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.3)', borderRadius: 4, color: '#fcd34d' }}>
                            <strong>Campus IT Network Advisory (Read-Only):</strong>
                            <ul style={{ margin: '3px 0 0 14px', padding: 0 }}>
                              {diag.subnet_analysis.warnings.map((w, idx) => <li key={idx}>{w}</li>)}
                            </ul>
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
      )}

      {showAddCam && (
        <ModalDialog title="Register Campus Camera" onClose={() => setShowAddCam(false)}>
          <div className="grid-2">
            <div>
              <label className="field-label">Camera Name</label>
              <input value={newCam.name} onChange={(e) => setNewCam({ ...newCam, name: e.target.value })} placeholder="Block A Corridor North" />
            </div>
            <div>
              <label className="field-label">Role</label>
              <select value={newCam.role} onChange={(e) => setNewCam({ ...newCam, role: e.target.value })}>
                <option value="entry">Entry / IN Doorway</option>
                <option value="exit">Exit / OUT Doorway</option>
                <option value="classroom">Classroom</option>
                <option value="corridor">Corridor</option>
                <option value="laboratory">Laboratory</option>
                <option value="library">Library</option>
                <option value="common_area">Common Area</option>
                <option value="parking">Parking</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div>
              <label className="field-label">Assigned Classroom / Room</label>
              <select value={newCam.room_id} onChange={(e) => setNewCam({ ...newCam, room_id: e.target.value })}>
                {rooms.length > 0
                  ? rooms.map((r) => <option key={r.id} value={r.id}>{r.code} — {r.name}</option>)
                  : (
                    <>
                      <option value="1">A-101 — Classroom 101</option>
                      <option value="2">A-102 — Classroom 102</option>
                    </>
                  )}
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
        </ModalDialog>
      )}

      {healthHistory && (
        <ModalDialog title={`Camera Health History — ${healthHistory.camera_uid.toUpperCase()}`} onClose={() => setHealthHistory(null)} maxWidth={680}>
          <div className="grid-3" style={{ marginBottom: 12 }}>
            <div className="stat-tile">
              <div style={{ fontSize: 10, color: 'var(--dim)' }}>MEASURED UPTIME</div>
              <strong className="mono" style={{ fontSize: 16 }}>{healthHistory.uptimePct !== null ? `${healthHistory.uptimePct}%` : '—'}</strong>
            </div>
            <div className="stat-tile">
              <div style={{ fontSize: 10, color: 'var(--dim)' }}>HEALTHY / TOTAL CHECKS</div>
              <strong className="mono" style={{ fontSize: 16 }}>{healthHistory.healthyChecks} / {healthHistory.checks}</strong>
            </div>
            <div className="stat-tile">
              <div style={{ fontSize: 10, color: 'var(--dim)' }}>AVG TCP LATENCY</div>
              <strong className="mono" style={{ fontSize: 16 }}>{healthHistory.avgLatencyMs} ms</strong>
            </div>
          </div>
          {healthHistory.logs.length === 0 ? (
            <EmptyState title="No diagnostic history recorded yet" description="Run Test Network, Test RTSP, or Test Decoder to collect telemetry." />
          ) : (
            <div className="table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
              <table>
                <thead><tr><th>Time</th><th>Status</th><th>Latency</th><th>Detail</th></tr></thead>
                <tbody>
                  {healthHistory.logs.map((l) => (
                    <tr key={l.id}>
                      <td className="mono" style={{ fontSize: 10 }}>{formatCampusDateTime(l.recorded_at, timezone)}</td>
                      <td><StatusBadge label={l.status} tone={l.status === 'healthy' ? 'ok' : 'warn'} /></td>
                      <td className="mono">{l.latency_ms}ms</td>
                      <td style={{ fontSize: 11, color: 'var(--muted)' }}>{l.error_message || 'OK'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </ModalDialog>
      )}

      {enhanceData && (
        <ModalDialog title={`Low-Light Calibration (${enhanceData.role.toUpperCase()} Camera)`} onClose={() => setEnhanceData(null)} maxWidth={780}>
          <div style={{ marginBottom: 10, fontSize: 12, color: 'var(--muted)' }}>
            Mean Luma: <strong className="mono">{enhanceData.data.luma}</strong> · Status: <strong>{enhanceData.data.lighting_status}</strong> · Auto-enhance active: <strong>{enhanceData.data.would_auto_enhance ? 'Yes' : 'No (normal lighting)'}</strong>
          </div>
          <div className="grid-2">
            <div>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4, fontWeight: 700 }}>ORIGINAL FRAME</div>
              <img src={`data:image/jpeg;base64,${enhanceData.data.original_b64}`} style={{ width: '100%', borderRadius: 6 }} alt="Original frame" />
            </div>
            <div>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4, fontWeight: 700 }}>CLAHE / GAMMA ENHANCED</div>
              <img src={`data:image/jpeg;base64,${enhanceData.data.enhanced_b64}`} style={{ width: '100%', borderRadius: 6 }} alt="Enhanced frame" />
            </div>
          </div>
        </ModalDialog>
      )}
    </div>
  )
}
