import { useCallback, useEffect, useState } from 'react'
import { Bookmark, Film, Trash2 } from 'lucide-react'
import { apiFetch, formatCampusDateTime, recordingVideoUrl } from '../api'
import type { CameraConfigItem, RecordingItem, User } from '../types'

type Props = {
  token: string
  user: User
  ticket: string
  timezone: string
  cameras: CameraConfigItem[]
}

export default function RecordingsPage({ token, user, ticket, timezone, cameras }: Props) {
  const [recordings, setRecordings] = useState<RecordingItem[]>([])
  const [camFilter, setCamFilter] = useState('all')
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false)
  const [activeRec, setActiveRec] = useState<RecordingItem | null>(null)
  const [err, setErr] = useState('')

  const canManage = ['admin', 'super_admin', 'security_operator'].includes(user.role)

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams()
      if (camFilter !== 'all') qs.set('camera_uid', camFilter)
      if (bookmarkedOnly) qs.set('bookmarked', 'true')
      const r = await apiFetch<{ recordings: RecordingItem[] }>(`/recordings?${qs.toString()}`, token)
      setRecordings(r.recordings || [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load recordings')
    }
  }, [token, camFilter, bookmarkedOnly])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function toggleBookmark(rec: RecordingItem) {
    await apiFetch(`/recordings/${rec.id}/bookmark`, token, {
      method: 'PATCH',
      body: JSON.stringify({ bookmarked: !rec.bookmarked, bookmark_note: rec.bookmark_note || 'Bookmarked by operator' }),
    })
    await load()
  }

  async function deleteRec(id: number) {
    await apiFetch(`/recordings/${id}`, token, { method: 'DELETE' })
    if (activeRec?.id === id) setActiveRec(null)
    await load()
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">Recordings &amp; CCTV Evidence Clips</h2>
          <p className="page-sub">
            Event-triggered and operator-captured CCTV clips separated from mobile staff evidence, protected by SHA-256 hashes &amp; retention policies.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <select value={camFilter} onChange={(e) => setCamFilter(e.target.value)} style={{ width: 190 }}>
            <option value="all">All Cameras</option>
            {cameras.map((c) => (
              <option key={c.camera_uid || c.role} value={c.camera_uid || c.role}>{c.name}</option>
            ))}
          </select>
          <button
            className={`btn btn-sm ${bookmarkedOnly ? 'btn-primary' : ''}`}
            onClick={() => setBookmarkedOnly((v) => !v)}
          >
            <Bookmark size={12} /> Bookmarked Only
          </button>
        </div>
      </div>

      {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.4)', background: 'var(--rose-bg)', marginBottom: 12 }}>{err}</div>}

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <div className="card-header">
            <h3 className="card-title"><Film size={15} color="#3b82f6" /> Captured Clips ({recordings.length})</h3>
          </div>
          {recordings.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--dim)' }}>
              No clips recorded yet. Use the "Clip" action on any live streaming tile in Live Cameras to bookmark ring-buffer footage.
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Clip / Camera</th>
                    <th>Timestamp</th>
                    <th>Duration</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {recordings.map((r) => (
                    <tr
                      key={r.id}
                      onClick={() => setActiveRec(r)}
                      style={{ cursor: 'pointer', background: activeRec?.id === r.id ? 'rgba(37,99,235,0.12)' : undefined }}
                    >
                      <td>
                        <div style={{ fontWeight: 600 }}>{r.camera_name || r.camera_uid}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{r.recording_uid}</div>
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>{formatCampusDateTime(r.started_at, timezone)}</td>
                      <td className="mono">{r.duration_sec}s</td>
                      <td onClick={(e) => e.stopPropagation()} style={{ display: 'flex', gap: 5 }}>
                        {canManage && (
                          <>
                            <button className={`btn btn-sm ${r.bookmarked ? 'btn-primary' : ''}`} onClick={() => void toggleBookmark(r)}>
                              <Bookmark size={11} />
                            </button>
                            <button className="btn btn-sm btn-danger" onClick={() => void deleteRec(r.id)}>
                              <Trash2 size={11} />
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Clip Playback &amp; Integrity</h3>
          </div>
          {!activeRec ? (
            <div style={{ padding: 36, textAlign: 'center', color: 'var(--dim)' }}>Select a clip to review footage and SHA-256 verification.</div>
          ) : (
            <div>
              {ticket && (
                <video
                  controls
                  playsInline
                  src={recordingVideoUrl(activeRec.id, ticket)}
                  style={{ width: '100%', maxHeight: 300, background: '#000', borderRadius: 5 }}
                />
              )}
              <div className="stat-tile" style={{ marginTop: 10, fontSize: 11 }}>
                <div><strong>Trigger Source:</strong> {activeRec.trigger_source || activeRec.recording_type}</div>
                <div><strong>SHA-256 Checksum:</strong> <span className="mono">{activeRec.sha256_hash || '—'}</span></div>
                {activeRec.bookmark_note && <div><strong>Note:</strong> {activeRec.bookmark_note}</div>}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
