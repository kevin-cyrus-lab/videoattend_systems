import { useCallback, useEffect, useState } from 'react'
import { FolderKanban, Plus, Trash2 } from 'lucide-react'
import { apiFetch } from '../api'
import type { CameraConfigItem, CameraGroupItem, User } from '../types'

type Props = {
  token: string
  user: User
  cameras: CameraConfigItem[]
}

export default function CameraGroupsPage({ token, user, cameras }: Props) {
  const [groups, setGroups] = useState<CameraGroupItem[]>([])
  const [name, setName] = useState('')
  const [groupType, setGroupType] = useState('attendance_zone')
  const [department, setDepartment] = useState('CSE')
  const [description, setDescription] = useState('')
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')

  const canManage = ['admin', 'super_admin', 'campus_admin'].includes(user.role)

  const load = useCallback(async () => {
    try {
      const r = await apiFetch<{ groups: CameraGroupItem[] }>('/camera-groups', token)
      setGroups(r.groups || [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load camera groups')
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function createGroup() {
    setErr('')
    try {
      await apiFetch('/camera-groups', token, {
        method: 'POST',
        body: JSON.stringify({ name, group_type: groupType, department, description, camera_uids: ['entry', 'exit'] }),
      })
      setName('')
      setDescription('')
      setMsg('Camera group created')
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Create group failed')
    }
  }

  async function toggleMember(grp: CameraGroupItem, camUid: string) {
    if (!canManage) return
    const next = grp.camera_uids.includes(camUid)
      ? grp.camera_uids.filter((id) => id !== camUid)
      : [...grp.camera_uids, camUid]
    await apiFetch(`/camera-groups/${grp.id}/members`, token, {
      method: 'PUT',
      body: JSON.stringify({ camera_uids: next }),
    })
    await load()
  }

  async function deleteGroup(id: number) {
    await apiFetch(`/camera-groups/${id}`, token, { method: 'DELETE' })
    await load()
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Camera Groups &amp; Attendance Zones</h2>
          <p className="page-sub">
            Assign one physical camera to multiple logical views (building, floor, department, zone) without opening duplicate RTSP connections.
          </p>
        </div>
      </div>

      {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.4)', background: 'var(--rose-bg)', marginBottom: 12 }}>{err}</div>}
      {msg && <div className="card" style={{ borderColor: 'rgba(16,185,129,0.4)', background: 'var(--emerald-bg)', marginBottom: 12 }}>{msg}</div>}

      {canManage && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-header">
            <h3 className="card-title"><Plus size={14} /> Create Logical Camera Group</h3>
          </div>
          <div className="grid-3">
            <div>
              <label className="field-label">Group Name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g., First Floor Security Perimeter" />
            </div>
            <div>
              <label className="field-label">Group Category</label>
              <select value={groupType} onChange={(e) => setGroupType(e.target.value)}>
                <option value="attendance_zone">Attendance Zone</option>
                <option value="security_zone">Security Zone</option>
                <option value="building">Building View</option>
                <option value="department">Department View</option>
                <option value="custom">Custom Collection</option>
              </select>
            </div>
            <div>
              <label className="field-label">Department</label>
              <input value={department} onChange={(e) => setDepartment(e.target.value)} />
            </div>
          </div>
          <label className="field-label">Description</label>
          <div style={{ display: 'flex', gap: 10 }}>
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Purpose and coverage notes" />
            <button className="btn btn-primary" disabled={!name.trim()} onClick={() => void createGroup()}>Create Group</button>
          </div>
        </div>
      )}

      <div className="grid-2">
        {groups.map((grp) => (
          <div key={grp.id} className="card">
            <div className="card-header">
              <div className="card-title">
                <FolderKanban size={15} color="#3b82f6" />
                <span>{grp.name}</span>
                <span className="badge badge-info">{grp.group_type}</span>
              </div>
              {canManage && (
                <button className="btn btn-sm btn-danger" onClick={() => void deleteGroup(grp.id)}>
                  <Trash2 size={12} />
                </button>
              )}
            </div>
            <p style={{ margin: '0 0 10px', color: 'var(--muted)', fontSize: 12 }}>{grp.description || 'Logical camera grouping'}</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {cameras.map((cam) => {
                const uid = cam.camera_uid || cam.role
                const checked = grp.camera_uids.includes(uid)
                return (
                  <label
                    key={uid}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '6px 10px',
                      borderRadius: 5,
                      border: '1px solid var(--border)',
                      background: checked ? 'rgba(37,99,235,0.08)' : 'var(--bg-elevated)',
                      cursor: canManage ? 'pointer' : 'default',
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!canManage}
                        onChange={() => void toggleMember(grp, uid)}
                        style={{ width: 15 }}
                      />
                      <strong>{cam.name}</strong>
                      <span className="badge badge-neutral">{cam.role.toUpperCase()}</span>
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>{cam.ip_address}</span>
                  </label>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
