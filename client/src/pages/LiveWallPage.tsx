import { memo, useCallback, useEffect, useMemo, useState } from 'react'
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
import { AlertBanner, EmptyState, ModalDialog, PageHeader, StatusBadge } from '../components/ui'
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

type TileProps = {
  cam: CameraConfigItem
  idx: number
  isMainStream: boolean
  ticket: string
  timezone: string
  zoom: number
  canOperate: boolean
  busyUid: string | null
  onDragStart: (idx: number) => void
  onDropTile: (idx: number) => void
  onStart: (uid: string) => void
  onStop: (uid: string) => void
  onCaptureClip: (cam: CameraConfigItem) => void
  onZoomChange: (uid: string, delta: number) => void
  onFullscreen: (cam: CameraConfigItem) => void
}

const CameraTile = memo(function CameraTile({
  cam,
  idx,
  isMainStream,
  ticket,
  timezone,
  zoom,
  canOperate,
  busyUid,
  onDragStart,
  onDropTile,
  onStart,
  onStop,
  onCaptureClip,
  onZoomChange,
  onFullscreen,
}: TileProps) {
  const uid = cam.camera_uid || cam.role
  const live = cam.live
  const st = live?.status || 'disconnected'
  const isConnected = st === 'connected' || st === 'test_mode'
  const streamSrc = useMemo(
    () => (isConnected && ticket ? mediaStreamUrl(uid, ticket, isMainStream ? 960 : 540) : ''),
    [isConnected, ticket, uid, isMainStream]
  )
  const tileStatusClass = isConnected
    ? 'status-connected'
    : st === 'reconnecting' || st === 'connecting' || st === 'stream_unstable'
      ? 'status-reconnecting'
      : st === 'disconnected'
        ? ''
        : 'status-error'

  return (
    <div
      draggable
      onDragStart={() => onDragStart(idx)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={() => onDropTile(idx)}
      className={`vms-tile ${tileStatusClass}`}
      title="Drag tile to reorder layout"
    >
      <div className="vms-tile-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: isConnected ? '#10b981' : st === 'reconnecting' ? '#f59e0b' : '#475569',
              flexShrink: 0,
            }}
          />
          <StatusBadge
            label={cam.role.toUpperCase()}
            tone={cam.role === 'entry' ? 'ok' : cam.role === 'exit' ? 'warn' : 'accent'}
          />
          <strong style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{cam.name}</strong>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {live?.stale_stream && (
            <StatusBadge label="STALE STREAM" tone="warn" />
          )}
          <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
            {isConnected ? `${live?.fps || 0} FPS • ${live?.decode_ms ?? 0}ms • ${live?.resolution || '—'}` : st}
          </span>
          <span className="badge badge-neutral" style={{ fontSize: 9 }}>
            {isMainStream ? 'MAIN' : 'SUB'}
          </span>
        </div>
      </div>

      <div className="video-stage" style={{ borderRadius: 0, border: 'none' }}>
        {streamSrc ? (
          <img
            src={streamSrc}
            alt={`${cam.name} live feed`}
            style={{ transform: `scale(${zoom})`, transition: 'transform 0.15s ease' }}
          />
        ) : (
          <div style={{ textAlign: 'center', padding: 16 }}>
            <Camera size={24} color="#475569" />
            <div style={{ fontWeight: 600, marginTop: 6, color: '#cbd5e1', fontSize: 12 }}>
              {st === 'reconnecting' ? `Reconnecting (${live?.next_retry_in_s || 0}s)…` : 'Feed Offline'}
            </div>
            <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 4 }}>
              {cam.building_name || 'Main Building'} • {cam.physical_location || cam.ip_address}
            </div>
            {live?.last_error && (
              <div style={{ fontSize: 10, color: '#fca5a5', marginTop: 4, maxWidth: 260 }}>
                {live.last_error}
              </div>
            )}
          </div>
        )}
        <div
          className="mono"
          style={{
            position: 'absolute',
            bottom: 6,
            left: 8,
            right: 8,
            display: 'flex',
            justifyContent: 'space-between',
            pointerEvents: 'none',
          }}
        >
          <span style={{ background: 'rgba(0,0,0,0.7)', padding: '2px 6px', borderRadius: 4, fontSize: 10, color: '#e2e8f0' }}>
            {cam.building_name || 'Campus'} • {cam.room_name || cam.physical_location || cam.ip_address}
          </span>
          {isConnected && (
            <span style={{ background: 'rgba(0,0,0,0.7)', padding: '2px 6px', borderRadius: 4, fontSize: 10, color: '#e2e8f0' }}>
              {formatCampusTime(live?.last_frame_at, timezone)} • {live?.faces_detected || 0} faces • {live?.active_consumers || 0} relay
            </span>
          )}
        </div>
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
              <button className="btn btn-sm btn-danger" disabled={busyUid === uid} onClick={() => onStop(uid)}>
                <Square size={11} /> Stop
              </button>
            ) : (
              <button className="btn btn-sm btn-emerald" disabled={busyUid === uid} onClick={() => onStart(uid)}>
                <Play size={11} /> Start
              </button>
            )
          )}
          {canOperate && isConnected && (
            <button
              className="btn btn-sm"
              disabled={busyUid === uid}
              title="Capture ring-buffer evidence clip"
              onClick={() => onCaptureClip(cam)}
            >
              <Film size={11} /> Clip
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <button className="btn btn-sm" title="Zoom out" onClick={() => onZoomChange(uid, -0.5)}>
            <ZoomOut size={11} />
          </button>
          <button className="btn btn-sm" title="Zoom in" onClick={() => onZoomChange(uid, 0.5)}>
            <ZoomIn size={11} />
          </button>
          <button className="btn btn-sm" title="Full-screen main stream" onClick={() => onFullscreen(cam)}>
            <Maximize2 size={11} />
          </button>
        </div>
      </div>
    </div>
  )
})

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
  const [focusCameraUid, setFocusCameraUid] = useState<string>('all')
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

  const filteredCameras = useMemo(() => {
    return cameras.filter((c) => {
      const uid = c.camera_uid || c.role
      if (focusCameraUid !== 'all' && uid !== focusCameraUid) return false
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
          (c.building_name || '').toLowerCase().includes(q) ||
          c.role.toLowerCase().includes(q)
        )
      }
      return true
    })
  }, [cameras, focusCameraUid, selectedGroupId, selectedBuildingId, groups, search])

  const orderedCameras = useMemo(() => {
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
    const effectiveMode = focusCameraUid !== 'all' ? '1x1' : gridMode
    return res.slice(0, GRID_LIMIT[effectiveMode] || 4)
  }, [filteredCameras, tileUids, focusCameraUid, gridMode])

  // Keyboard shortcuts specific to Live Camera Wall (1-4 grid switch, F fullscreen)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement | null
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT')) return
      if (e.key === '1') setGridMode('1x1')
      else if (e.key === '2') setGridMode('1x2')
      else if (e.key === '3') setGridMode('2x2')
      else if (e.key === '4') setGridMode('3x3')
      else if (e.key.toLowerCase() === 'f' && orderedCameras.length > 0) {
        setFullscreenCam((prev) => (prev ? null : orderedCameras[0]))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [orderedCameras])

  const handleStart = useCallback(async (uid: string) => {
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
  }, [token, onRefresh])

  const handleStop = useCallback(async (uid: string) => {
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
  }, [token, onRefresh])

  const handleCaptureClip = useCallback(async (cam: CameraConfigItem) => {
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
  }, [token])

  const handleZoomChange = useCallback((uid: string, delta: number) => {
    setZoomByCam((z) => ({ ...z, [uid]: Math.max(1, Math.min(3, (z[uid] || 1) + delta)) }))
  }, [])

  const handleDropTile = useCallback((targetIdx: number) => {
    if (dragIdx === null || dragIdx === targetIdx) return
    const curOrder = orderedCameras.map((c) => c.camera_uid || c.role)
    const [moved] = curOrder.splice(dragIdx, 1)
    curOrder.splice(targetIdx, 0, moved)
    setTileUids(curOrder)
    setDragIdx(null)
  }, [dragIdx, orderedCameras])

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
    setFocusCameraUid('all')
    setGridMode((lay.grid_mode as '1x1' | '1x2' | '2x2' | '3x3' | '4x4') || '2x2')
    setTileUids(lay.tiles || [])
    setLayoutName(lay.name)
  }

  const effectiveGrid = focusCameraUid !== 'all' ? '1x1' : gridMode

  return (
    <div>
      <PageHeader
        breadcrumb="Operations"
        title="Live Camera Wall"
        subtitle="Single-connection RTSP worker relay shared across matrices, groups, and snapshots without duplicate camera logins."
        actions={
          <>
            <select value={focusCameraUid} onChange={(e) => setFocusCameraUid(e.target.value)} style={{ width: 165 }}>
              <option value="all">All Grid Cameras</option>
              {cameras.map((c) => (
                <option key={c.camera_uid || c.role} value={c.camera_uid || c.role}>{c.name}</option>
              ))}
            </select>
            <div style={{ display: 'flex', border: '1px solid var(--border-strong)', borderRadius: 5, overflow: 'hidden' }}>
              {(['1x1', '1x2', '2x2', '3x3', '4x4'] as const).map((m) => (
                <button
                  key={m}
                  className="btn btn-sm"
                  style={{
                    borderRadius: 0,
                    border: 'none',
                    background: effectiveGrid === m ? 'var(--accent)' : 'var(--surface-2)',
                    color: effectiveGrid === m ? '#fff' : 'var(--muted)',
                  }}
                  onClick={() => { setFocusCameraUid('all'); setGridMode(m) }}
                >
                  {m}
                </button>
              ))}
            </div>
            {orderedCameras.length > 0 && (
              <button className="btn btn-sm" onClick={() => setFullscreenCam(orderedCameras[0])} title="Full-screen first camera (F)">
                <Maximize2 size={13} /> Full Screen
              </button>
            )}
            <button className="btn btn-sm" onClick={onRefresh}>
              <RefreshCw size={13} /> Refresh
            </button>
            <button className="btn btn-sm btn-primary" onClick={onOpenManageCameras}>
              <Plus size={13} /> Manage Cameras
            </button>
          </>
        }
      />

      {error && <AlertBanner tone="err">{error}</AlertBanner>}
      {notice && <AlertBanner tone="ok">{notice}</AlertBanner>}

      <div className="vms-workspace">
        <div className="vms-tree">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12, marginBottom: 10 }}>
            <FolderTree size={14} color="#3b82f6" /> Logical &amp; Physical Tree
          </div>

          <div style={{ position: 'relative', marginBottom: 10 }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--dim)' }} />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search cameras, IP, room…"
              style={{ paddingLeft: 28 }}
            />
          </div>

          <div className="ctrl-nav-group-label" style={{ paddingLeft: 2 }}>Buildings</div>
          <button
            className={`ctrl-nav-btn ${selectedBuildingId === 'all' && selectedGroupId === 'all' ? 'active' : ''}`}
            onClick={() => { setSelectedBuildingId('all'); setSelectedGroupId('all'); setFocusCameraUid('all') }}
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

          <div className="ctrl-nav-group-label" style={{ paddingLeft: 2 }}>Camera Groups</div>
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

          <div className="ctrl-nav-group-label" style={{ paddingLeft: 2 }}>Saved Operational Layouts</div>
          {layouts.map((lay) => (
            <button key={lay.id} className="ctrl-nav-btn" onClick={() => applyLayout(lay)}>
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

        <div>
          {orderedCameras.length === 0 ? (
            <div className="card">
              <EmptyState title="No cameras match the active filter" description="Adjust building, group, or search criteria to show camera feeds." />
            </div>
          ) : (
            <div className={`vms-grid vms-grid-${effectiveGrid}`}>
              {orderedCameras.map((cam, idx) => {
                const uid = cam.camera_uid || cam.role
                return (
                  <CameraTile
                    key={uid}
                    cam={cam}
                    idx={idx}
                    isMainStream={effectiveGrid === '1x1' || effectiveGrid === '1x2'}
                    ticket={ticket}
                    timezone={timezone}
                    zoom={zoomByCam[uid] || 1}
                    canOperate={canOperate}
                    busyUid={busyUid}
                    onDragStart={setDragIdx}
                    onDropTile={handleDropTile}
                    onStart={handleStart}
                    onStop={handleStop}
                    onCaptureClip={handleCaptureClip}
                    onZoomChange={handleZoomChange}
                    onFullscreen={setFullscreenCam}
                  />
                )
              })}
            </div>
          )}
        </div>
      </div>

      {fullscreenCam && (
        <ModalDialog title={`${fullscreenCam.name} (${fullscreenCam.ip_address})`} onClose={() => setFullscreenCam(null)} maxWidth={980}>
          <div className="video-stage">
            {fullscreenCam.live?.status === 'connected' && ticket ? (
              <img src={mediaStreamUrl(fullscreenCam.camera_uid || fullscreenCam.role, ticket, 1280)} alt={fullscreenCam.name} />
            ) : (
              <div style={{ color: 'var(--dim)' }}>Stream offline</div>
            )}
          </div>
        </ModalDialog>
      )}
    </div>
  )
}
