import { useCallback, useEffect, useState } from 'react'
import {
  Camera,
  Film,
  FolderTree,
  Grid2x2,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Square,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { apiFetch, formatCampusTime, mediaStreamUrl } from '../api'
import type {
  CameraConfigItem,
  CameraGroupItem,
  CameraLayoutItem,
  CampusHierarchyResponse,
  User,
} from '../types'

type Props = {
  token: string
  user: User
  ticket: string
  timezone: string
  cameras: CameraConfigItem[]
  onRefresh: () => void
  onOpenManageCameras: () => void
}

const GRID_LIMIT: Record<string, number> = {
  '1x1': 1,
  '1x2': 2,
  '2x2': 4,
  '3x3': 9,
  '4x4': 16,
}

export default function LiveWallPage({
  token,
  user,
  ticket,
  timezone,
  cameras,
  onRefresh,
  onOpenManageCameras,
}: Props) {
  const [hierarchy, setHierarchy] = useState<CampusHierarchyResponse | null>(null)
  const [layouts, setLayouts] = useState<CameraLayoutItem[]>([])
  const [groups, setGroups] = useState<CameraGroupItem[]>([])
  const [gridMode, setGridMode] = useState<'1x1' | '1x2' | '2x2' | '3x3' | '4x4'>(() =>
    cameras.length > 2 ? '2x2' : '1x2'
  )
  const [tileUids, setTileUids] = useState<string[]>(() => cameras.map((c) => c.camera_uid || c.role))
  const [selectedGroupId, setSelectedGroupId] = useState<number | 'all'>('all')
  const [selectedBuildingId, setSelectedBuildingId] = useState<number | 'all'>('all')
  const [search, setSearch] = useState('')
  const [layoutName, setLayoutName] = useState('Control Room Matrix')
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [zoomByCam, setZoomByCam] = useState<Record<string, number>>({})
  const [fullscreenCam, setFullscreenCam] = useState<CameraConfigItem | null>(null)
  const [busyUid, setBusyUid] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const canOperate = ['admin', 'super_admin', 'campus_admin', 'security_operator', 'faculty'].includes(user.role)

  const loadMeta = useCallback(async () => {
    try {
      const [hRes, lRes, gRes] = await Promise.all([
        apiFetch<CampusHierarchyResponse>('/campus/hierarchy', token),
        apiFetch<{ layouts: CameraLayoutItem[] }>('/camera-layouts', token),
        apiFetch<{ groups: CameraGroupItem[] }>('/camera-groups', token),
      ])
      setHierarchy(hRes)
      setLayouts(lRes.layouts || [])
      setGroups(gRes.groups || [])
    } catch {
      // Non-fatal
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void loadMeta() }, 0)
    return () => clearTimeout(t)
  }, [loadMeta])

  const filteredCameras = cameras.filter((c) => {
    const uid = c.camera_uid || c.role
    if (selectedGroupId !== 'all') {
      const grp = groups.find((g) => g.id === selectedGroupId)
      if (grp && !grp.camera_uids.includes(uid)) return false
    }
    if (selectedBuildingId !== 'all' && c.building_id !== selectedBuildingId) return false
    if (search.trim()) {
      const q = search.toLowerCase()
      return (
        c.name.toLowerCase().includes(q) ||
        (c.ip_address || '').toLowerCase().includes(q) ||
        (c.physical_location || '').toLowerCase().includes(q) ||
        c.role.toLowerCase().includes(q)
      )
    }
    return true
  })

  const orderedCameras = (() => {
    const map = new Map(filteredCameras.map((c) => [c.camera_uid || c.role, c]))
    const res: CameraConfigItem[] = []
    for (const uid of tileUids) {
      const hit = map.get(uid)
      if (hit) {
        res.push(hit)
        map.delete(uid)
      }
    }
    for (const rest of map.values()) res.push(rest)
    return res.slice(0, GRID_LIMIT[gridMode] || 4)
  })()

  async function handleStart(uid: string) {
    setBusyUid(uid)
    setError('')
    setNotice('')
    try {
      const r = await apiFetch<{ ok: boolean; error?: string }>(`/cameras/${encodeURIComponent(uid)}/start`, token, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      if (!r.ok && r.error) setError(r.error)
      else setNotice(`Started stream for ${uid.toUpperCase()}`)
      onRefresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to start stream')
    } finally {
      setBusyUid(null)
    }
  }

  async function handleStop(uid: string) {
    setBusyUid(uid)
    try {
      await apiFetch(`/cameras/${encodeURIComponent(uid)}/stop`, token, { method: 'POST' })
      setNotice(`Stopped ${uid.toUpperCase()}`)
      onRefresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Stop failed')
    } finally {
      setBusyUid(null)
    }
  }

  async function handleCaptureClip(cam: CameraConfigItem) {
    const uid = cam.camera_uid || cam.role
    setBusyUid(uid)
    setError('')
    setNotice('')
    try {
      const r = await apiFetch<{ ok: boolean; recording?: { recording_uid: string; duration_sec: number } }>(
        `/cameras/${encodeURIComponent(uid)}/capture-clip`,
        token,
        { method: 'POST', body: JSON.stringify({ bookmark: true, note: `Captured from Live Wall (${cam.name})` }) }
      )
      setNotice(`Saved evidence clip ${r.recording?.recording_uid || ''} (${r.recording?.duration_sec || 0}s)`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Clip capture failed (camera must be streaming frames)')
    } finally {
      setBusyUid(null)
    }
  }

  async function handleSaveLayout() {
    if (!layoutName.trim()) return
    try {
      await apiFetch('/camera-layouts', token, {
        method: 'POST',
        body: JSON.stringify({ name: layoutName.trim(), grid_mode: gridMode, tiles: orderedCameras.map((c) => c.camera_uid || c.role) }),
      })
      setNotice(`Saved layout "${layoutName.trim()}"`)
      await loadMeta()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save layout')
    }
  }

  function applyLayout(lay: CameraLayoutItem) {
    setGridMode((lay.grid_mode as '1x1' | '1x2' | '2x2' | '3x3' | '4x4') || '2x2')
    setTileUids(lay.tiles || [])
    setLayoutName(lay.name)
  }

  function handleDropTile(targetIdx: number) {
    if (dragIdx === null || dragIdx === targetIdx) return
    const curOrder = orderedCameras.map((c) => c.camera_uid || c.role)
    const [moved] = curOrder.splice(dragIdx, 1)
    curOrder.splice(targetIdx, 0, moved)
    setTileUids(curOrder)
    setDragIdx(null)
  }

  const getTileStatusClass = (cam: CameraConfigItem) => {
    const st = cam.live?.status || 'disconnected'
    if (st === 'connected') return 'status-connected'
    if (st === 'reconnecting' || st === 'connecting' || st === 'stream_unstable') return 'status-reconnecting'
    if (st === 'disconnected') return ''
    return 'status-error'
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Live Camera Wall (VMS Matrix)</h2>
          <p className="page-sub">
            Single-connection RTSP worker relay shared across grids, groups, and snapshots. Zero duplicate camera logins.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ display: 'flex', border: '1px solid var(--border-strong)', borderRadius: 5, overflow: 'hidden' }}>
            {(['1x1', '1x2', '2x2', '3x3', '4x4'] as const).map((m) => (
              <button
                key={m}
                className="btn btn-sm"
                style={{
                  borderRadius: 0,
                  border: 'none',
                  background: gridMode === m ? 'var(--accent)' : 'var(--surface-2)',
                  color: gridMode === m ? '#fff' : 'var(--muted)',
                }}
                onClick={() => setGridMode(m)}
              >
                {m}
              </button>
            ))}
          </div>
          <button className="btn btn-sm" onClick={onRefresh}>
            <RefreshCw size={13} /> Sync Status
          </button>
          <button className="btn btn-sm btn-primary" onClick={onOpenManageCameras}>
            <Plus size={13} /> Register Camera
          </button>
        </div>
      </div>

      {error && (
        <div className="card" style={{ borderColor: 'rgba(239,68,68,0.45)', background: 'var(--rose-bg)', marginBottom: 12, color: '#fca5a5' }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="card" style={{ borderColor: 'rgba(16,185,129,0.4)', background: 'var(--emerald-bg)', marginBottom: 12, color: '#6ee7b7' }}>
          {notice}
        </div>
      )}

      <div className="vms-workspace">
        {/* Left Logical & Physical Camera Tree */}
        <div className="vms-tree">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12, marginBottom: 10 }}>
            <FolderTree size={14} color="#3b82f6" /> Logical &amp; Physical Tree
          </div>

          <div style={{ position: 'relative', marginBottom: 10 }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--dim)' }} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search cameras, IP, room..."
              style={{ paddingLeft: 28 }}
            />
          </div>

          <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--dim)', textTransform: 'uppercase', marginBottom: 4 }}>
            Buildings / Sites
          </div>
          <button
            className={`ctrl-nav-btn ${selectedBuildingId === 'all' && selectedGroupId === 'all' ? 'active' : ''}`}
            onClick={() => { setSelectedBuildingId('all'); setSelectedGroupId('all') }}
          >
            <span>All Campus Cameras</span>
            <span className="mono">{cameras.length}</span>
          </button>
          {(hierarchy?.buildings || []).map((b) => (
            <button
              key={b.id}
              className={`ctrl-nav-btn ${selectedBuildingId === b.id ? 'active' : ''}`}
              onClick={() => { setSelectedBuildingId(b.id); setSelectedGroupId('all') }}
            >
              <span>{b.code} • {b.name.split('—')[0]}</span>
              <span className="mono">{cameras.filter((c) => c.building_id === b.id).length}</span>
            </button>
          ))}

          <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--dim)', textTransform: 'uppercase', marginTop: 10, marginBottom: 4 }}>
            Camera Groups
          </div>
          {groups.map((g) => (
            <button
              key={g.id}
              className={`ctrl-nav-btn ${selectedGroupId === g.id ? 'active' : ''}`}
              onClick={() => { setSelectedGroupId(g.id); setSelectedBuildingId('all') }}
            >
              <span>{g.name}</span>
              <span className="mono">{g.camera_uids.length}</span>
            </button>
          ))}

          <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--dim)', textTransform: 'uppercase', marginTop: 12, marginBottom: 6 }}>
            Saved Matrix Layouts
          </div>
          {layouts.map((lay) => (
            <button
              key={lay.id}
              className="ctrl-nav-btn"
              onClick={() => applyLayout(lay)}
            >
              <span><Grid2x2 size={12} style={{ marginRight: 5, verticalAlign: 'middle' }} />{lay.name}</span>
              <span className="badge badge-neutral">{lay.grid_mode}</span>
            </button>
          ))}

          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            <input value={layoutName} onChange={(e) => setLayoutName(e.target.value)} placeholder="Layout name" />
            <button className="btn btn-sm btn-primary" title="Save current grid arrangement" onClick={() => void handleSaveLayout()}>
              <Save size={12} />
            </button>
          </div>
        </div>

        {/* Right Multi-Camera Video Matrix */}
        <div>
          {orderedCameras.length === 0 ? (
            <div className="card" style={{ textAlign: 'center', padding: 36, color: 'var(--dim)' }}>
              No cameras match the selected building/group filter.
            </div>
          ) : (
            <div className={`vms-grid vms-grid-${gridMode}`}>
              {orderedCameras.map((cam, idx) => {
                const uid = cam.camera_uid || cam.role
                const live = cam.live
                const isConnected = live?.status === 'connected'
                const zoom = zoomByCam[uid] || 1
                const isMainStream = gridMode === '1x1' || gridMode === '1x2'
                return (
                  <div
                    key={uid}
                    draggable
                    onDragStart={() => setDragIdx(idx)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleDropTile(idx)}
                    className={`vms-tile ${getTileStatusClass(cam)}`}
                    title="Drag tile to reorder layout"
                  >
                    <div className="vms-tile-bar">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <span
                          className={`badge ${
                            cam.role === 'entry' ? 'badge-ok' : cam.role === 'exit' ? 'badge-warn' : 'badge-info'
                          }`}
                        >
                          {cam.role.toUpperCase()}
                        </span>
                        <strong style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{cam.name}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
                          {isConnected ? `${live?.fps || 0} FPS • ${live?.resolution || '—'}` : (live?.status || 'offline')}
                        </span>
                        <span className="badge badge-neutral" style={{ fontSize: 9 }}>
                          {isMainStream ? 'MAIN' : 'SUB'}
                        </span>
                      </div>
                    </div>

                    <div className="video-stage" style={{ borderRadius: 0, border: 'none' }}>
                      {isConnected && ticket ? (
                        <img
                          src={mediaStreamUrl(uid, ticket, isMainStream ? 960 : 540)}
                          alt={`${cam.name} live feed`}
                          style={{ transform: `scale(${zoom})`, transition: 'transform 0.15s ease' }}
                        />
                      ) : (
                        <div style={{ textAlign: 'center', padding: 16 }}>
                          <Camera size={26} color="#475569" />
                          <div style={{ fontWeight: 600, marginTop: 6, color: '#cbd5e1' }}>
                            {live?.status === 'reconnecting' ? `Reconnecting (${live?.next_retry_in_s || 0}s)…` : 'Feed Offline'}
                          </div>
                          <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 4 }}>
                            {cam.ip_address}:{cam.port} • {cam.physical_location || cam.building_name || 'Campus'}
                          </div>
                          {live?.last_error && (
                            <div style={{ fontSize: 10, color: '#fca5a5', marginTop: 4, maxWidth: 260 }}>
                              {live.last_error}
                            </div>
                          )}
                        </div>
                      )}
                      {isConnected && (
                        <div
                          className="mono"
                          style={{
                            position: 'absolute',
                            bottom: 6,
                            left: 8,
                            background: 'rgba(0,0,0,0.68)',
                            padding: '2px 7px',
                            borderRadius: 4,
                            fontSize: 10,
                            color: '#e2e8f0',
                          }}
                        >
                          {formatCampusTime(live?.last_frame_at, timezone)} • {live?.faces_detected || 0} faces
                        </div>
                      )}
                    </div>

                    <div
                      style={{
                        background: 'var(--surface)',
                        borderTop: '1px solid var(--border)',
                        padding: '6px 8px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', gap: 5 }}>
                        {canOperate && (
                          isConnected || live?.running ? (
                            <button className="btn btn-sm btn-danger" disabled={busyUid === uid} onClick={() => void handleStop(uid)}>
                              <Square size={11} /> Stop
                            </button>
                          ) : (
                            <button className="btn btn-sm btn-emerald" disabled={busyUid === uid} onClick={() => void handleStart(uid)}>
                              <Play size={11} /> Start
                            </button>
                          )
                        )}
                        {canOperate && isConnected && (
                          <button
                            className="btn btn-sm"
                            disabled={busyUid === uid}
                            title="Capture ring-buffer evidence clip"
                            onClick={() => void handleCaptureClip(cam)}
                          >
                            <Film size={11} /> Clip
                          </button>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          className="btn btn-sm"
                          title="Zoom out"
                          onClick={() => setZoomByCam((z) => ({ ...z, [uid]: Math.max(1, (z[uid] || 1) - 0.5) }))}
                        >
                          <ZoomOut size={11} />
                        </button>
                        <button
                          className="btn btn-sm"
                          title="Zoom in"
                          onClick={() => setZoomByCam((z) => ({ ...z, [uid]: Math.min(3, (z[uid] || 1) + 0.5) }))}
                        >
                          <ZoomIn size={11} />
                        </button>
                        <button className="btn btn-sm" title="Full-screen main stream" onClick={() => setFullscreenCam(cam)}>
                          <Maximize2 size={11} />
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {fullscreenCam && (
        <div className="modal-backdrop" onClick={() => setFullscreenCam(null)}>
          <div className="modal-box" style={{ maxWidth: 980 }} onClick={(e) => e.stopPropagation()}>
            <div className="card-header">
              <div className="card-title">
                <span>{fullscreenCam.name}</span>
                <span className="badge badge-info">{fullscreenCam.role.toUpperCase()}</span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>{fullscreenCam.ip_address}</span>
              </div>
              <button className="btn btn-sm" onClick={() => setFullscreenCam(null)}>Close</button>
            </div>
            <div className="video-stage">
              {fullscreenCam.live?.status === 'connected' && ticket ? (
                <img src={mediaStreamUrl(fullscreenCam.camera_uid || fullscreenCam.role, ticket, 1280)} alt={fullscreenCam.name} />
              ) : (
                <div style={{ color: 'var(--dim)' }}>Stream offline</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
