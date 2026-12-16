import { useCallback, useEffect, useState } from 'react'
import { Building2, Camera, MapPin, Plus } from 'lucide-react'
import { apiFetch } from '../api'
import type { CampusHierarchyResponse, User } from '../types'

type Props = {
  token: string
  user: User
  onSelectBuildingCameras: () => void
}

export default function CampusMapPage({ token, user, onSelectBuildingCameras }: Props) {
  const [data, setData] = useState<CampusHierarchyResponse | null>(null)
  const [selectedBuildingId, setSelectedBuildingId] = useState<number | null>(null)
  const [showAddBld, setShowAddBld] = useState(false)
  const [bldForm, setBldForm] = useState({ code: '', name: '', floors_count: '2', map_x: '50', map_y: '50' })
  const [roomForm, setRoomForm] = useState({ building_id: '1', code: '', name: '', room_type: 'classroom', department: 'CSE', capacity: '60' })
  const [showAddRoom, setShowAddRoom] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const canManage = ['admin', 'super_admin', 'campus_admin'].includes(user.role)

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<CampusHierarchyResponse>('/campus/hierarchy', token)
      setData(r)
      if (!selectedBuildingId && r.buildings.length > 0) {
        setSelectedBuildingId(r.buildings[0].id)
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load campus map')
    }
  }, [token, selectedBuildingId])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function addBuilding() {
    setErr('')
    try {
      await apiFetch('/campus/buildings', token, {
        method: 'POST',
        body: JSON.stringify({
          code: bldForm.code,
          name: bldForm.name,
          floors_count: Number(bldForm.floors_count),
          map_x: Number(bldForm.map_x),
          map_y: Number(bldForm.map_y),
        }),
      })
      setShowAddBld(false)
      setMsg('Building added to campus map')
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to add building')
    }
  }

  async function addRoom() {
    setErr('')
    try {
      await apiFetch('/campus/rooms', token, {
        method: 'POST',
        body: JSON.stringify({
          ...roomForm,
          building_id: Number(roomForm.building_id),
          capacity: Number(roomForm.capacity),
        }),
      })
      setShowAddRoom(false)
      setMsg('Room registered on floor plan')
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to add room')
    }
  }

  const buildings = data?.buildings || []
  const rooms = data?.rooms || []
  const cameras = data?.cameras || []
  const selectedRooms = rooms.filter((r) => selectedBuildingId === null || r.building_id === selectedBuildingId)

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Campus Map &amp; Spatial Topology</h2>
          <p className="page-sub">
            Buildings, floors, classrooms, laboratories, and deployed camera nodes across {data?.campuses?.[0]?.name || 'Campus A'}.
          </p>
        </div>
        {canManage && (
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm" onClick={() => setShowAddRoom(true)}><Plus size={13} /> Add Room</button>
            <button className="btn btn-sm btn-primary" onClick={() => setShowAddBld(true)}><Plus size={13} /> Add Building</button>
          </div>
        )}
      </div>

      {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.45)', background: 'var(--rose-bg)', marginBottom: 12, color: '#fca5a5' }}>{err}</div>}
      {msg && <div className="card" style={{ borderColor: 'rgba(16,185,129,0.45)', background: 'var(--emerald-bg)', marginBottom: 12, color: '#6ee7b7' }}>{msg}</div>}

      <div className="grid-2" style={{ alignItems: 'start' }}>
        {/* Left Interactive Campus Topology Vector Canvas */}
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><MapPin size={15} color="#3b82f6" /> Interactive Site Schematic</h3>
            <span className="badge badge-info">{buildings.length} Buildings • {cameras.length} Cameras</span>
          </div>
          <div style={{ background: '#07090d', border: '1px solid var(--border-strong)', borderRadius: 6, padding: 12 }}>
            <svg viewBox="0 0 600 340" style={{ width: '100%', height: 'auto', display: 'block' }}>
              <defs>
                <pattern id="campus-grid" width="30" height="30" patternUnits="userSpaceOnUse">
                  <path d="M 30 0 L 0 0 0 30" fill="none" stroke="#161d29" strokeWidth="1" />
                </pattern>
              </defs>
              <rect width="600" height="340" fill="url(#campus-grid)" rx="4" />

              {/* Campus spine walkway */}
              <path d="M 70 170 L 530 170" stroke="#1e293b" strokeWidth="8" strokeLinecap="round" />

              {buildings.map((b) => {
                const bx = (b.map_x / 100) * 520 + 40
                const by = (b.map_y / 100) * 240 + 45
                const bCams = cameras.filter((c) => c.building_id === b.id)
                const online = bCams.filter((c) => c.status === 'connected').length
                const isSel = selectedBuildingId === b.id
                return (
                  <g
                    key={b.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() => setSelectedBuildingId(b.id)}
                  >
                    <line x1={bx} y1={by} x2={bx} y2={170} stroke="#334155" strokeWidth="2" strokeDasharray="4 4" />
                    <rect
                      x={bx - 82}
                      y={by - 36}
                      width="164"
                      height="72"
                      rx="6"
                      fill={isSel ? '#152238' : '#111620'}
                      stroke={isSel ? '#3b82f6' : '#2d3748'}
                      strokeWidth={isSel ? 2 : 1.2}
                    />
                    <text x={bx - 68} y={by - 12} fill="#f8fafc" fontSize="12" fontWeight="700">
                      {b.code}
                    </text>
                    <text x={bx - 68} y={by + 6} fill="#94a3b8" fontSize="10">
                      {b.name.slice(0, 22)}
                    </text>
                    <circle cx={bx + 62} cy={by - 15} r="5" fill={online > 0 ? '#10b981' : '#f59e0b'} />
                    <text x={bx - 68} y={by + 24} fill="#60a5fa" fontSize="10">
                      {bCams.length} cam(s) • {b.floors_count} floors
                    </text>
                  </g>
                )
              })}
            </svg>
          </div>
        </div>

        {/* Right Selected Building Rooms & Deployed Cameras */}
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Building2 size={15} color="#10b981" /> Rooms &amp; Camera Coverage</h3>
            <button className="btn btn-sm" onClick={onSelectBuildingCameras}>
              <Camera size={12} /> Open Matrix
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {selectedRooms.map((rm) => {
              const rmCams = cameras.filter((c) => c.room_id === rm.id)
              return (
                <div key={rm.id} className="stat-tile">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <strong>{rm.code} — {rm.name}</strong>
                    <span className="badge badge-neutral">{rm.room_type} • {rm.department}</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 6 }}>
                    Capacity: {rm.capacity} students
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {rmCams.length === 0 ? (
                      <span style={{ fontSize: 11, color: 'var(--dim)' }}>No cameras assigned to this zone</span>
                    ) : (
                      rmCams.map((c) => (
                        <span key={c.camera_uid || c.role} className={`badge ${c.status === 'connected' ? 'badge-ok' : 'badge-warn'}`}>
                          {c.name} ({c.role.toUpperCase()}) • {c.ip_address}
                        </span>
                      ))
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {showAddBld && (
        <div className="modal-backdrop" onClick={() => setShowAddBld(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Register Campus Building</h3>
            <label className="field-label">Building Code</label>
            <input value={bldForm.code} onChange={(e) => setBldForm({ ...bldForm, code: e.target.value })} placeholder="BLK-C" />
            <label className="field-label">Building Name</label>
            <input value={bldForm.name} onChange={(e) => setBldForm({ ...bldForm, name: e.target.value })} placeholder="Block C — Research Center" />
            <div className="grid-3">
              <div>
                <label className="field-label">Floors</label>
                <input type="number" value={bldForm.floors_count} onChange={(e) => setBldForm({ ...bldForm, floors_count: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Map X (%)</label>
                <input type="number" value={bldForm.map_x} onChange={(e) => setBldForm({ ...bldForm, map_x: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Map Y (%)</label>
                <input type="number" value={bldForm.map_y} onChange={(e) => setBldForm({ ...bldForm, map_y: e.target.value })} />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button className="btn" onClick={() => setShowAddBld(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void addBuilding()}>Save Building</button>
            </div>
          </div>
        </div>
      )}

      {showAddRoom && (
        <div className="modal-backdrop" onClick={() => setShowAddRoom(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Add Classroom / Zone</h3>
            <label className="field-label">Building</label>
            <select value={roomForm.building_id} onChange={(e) => setRoomForm({ ...roomForm, building_id: e.target.value })}>
              {buildings.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </select>
            <div className="grid-2">
              <div>
                <label className="field-label">Room Code</label>
                <input value={roomForm.code} onChange={(e) => setRoomForm({ ...roomForm, code: e.target.value })} placeholder="A-105" />
              </div>
              <div>
                <label className="field-label">Room Name</label>
                <input value={roomForm.name} onChange={(e) => setRoomForm({ ...roomForm, name: e.target.value })} placeholder="Classroom 105" />
              </div>
            </div>
            <div className="grid-3">
              <div>
                <label className="field-label">Type</label>
                <select value={roomForm.room_type} onChange={(e) => setRoomForm({ ...roomForm, room_type: e.target.value })}>
                  <option value="classroom">Classroom</option>
                  <option value="laboratory">Laboratory</option>
                  <option value="corridor">Corridor</option>
                  <option value="library">Library</option>
                </select>
              </div>
              <div>
                <label className="field-label">Department</label>
                <input value={roomForm.department} onChange={(e) => setRoomForm({ ...roomForm, department: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Capacity</label>
                <input type="number" value={roomForm.capacity} onChange={(e) => setRoomForm({ ...roomForm, capacity: e.target.value })} />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button className="btn" onClick={() => setShowAddRoom(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => void addRoom()}>Create Room</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
