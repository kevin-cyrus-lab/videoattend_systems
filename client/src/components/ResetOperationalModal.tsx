import { useState } from 'react'
import { RotateCcw, ShieldAlert } from 'lucide-react'
import { apiFetch } from '../api'

type ResetResponse = {
  ok: boolean
  filesRemoved: number
  preserved: {
    students: number
    biometric_templates: number
    subjects: number
    cameras: number
  }
}

type Props = {
  token: string
  onClose: () => void
  onResetComplete: (summaryText: string) => void
}

export default function ResetOperationalModal({ token, onClose, onResetComplete }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function handleConfirmReset() {
    setBusy(true)
    setError('')
    try {
      const r = await apiFetch<ResetResponse>('/system/reset-operational-data', token, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      onResetComplete(
        `Operational logs & attendance cleared. Preserved ${r.preserved.students} registered students, ${r.preserved.biometric_templates} face embeddings, ${r.preserved.subjects} subjects, and ${r.preserved.cameras} cameras.`
      )
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to reset operational data')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => { if (!busy) onClose() }}>
      <div className="modal-box" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
        <div className="panel-header" style={{ marginBottom: 10 }}>
          <h3 className="panel-title">
            <ShieldAlert size={16} color="#f59e0b" />
            <span>Reset Attendance &amp; Operational Data</span>
          </h3>
        </div>

        <div className="stat-tile" style={{ marginBottom: 10, borderColor: 'rgba(239,68,68,0.35)' }}>
          <div style={{ fontWeight: 700, fontSize: 12, color: '#fca5a5', marginBottom: 4 }}>
            This will clear:
          </div>
          <ul style={{ margin: '0 0 0 16px', padding: 0, fontSize: 12, color: 'var(--muted)' }}>
            <li>All attendance events, occupancy counts &amp; sessions</li>
            <li>Unknown person detections &amp; captured crops</li>
            <li>Review cases, staff verification clips &amp; CCTV recordings</li>
            <li>Active AI face tracker history &amp; system event logs</li>
          </ul>
        </div>

        <div className="stat-tile" style={{ marginBottom: 12, borderColor: 'rgba(16,185,129,0.4)' }}>
          <div style={{ fontWeight: 700, fontSize: 12, color: '#6ee7b7', marginBottom: 4 }}>
            Strictly preserved (untouched):
          </div>
          <ul style={{ margin: '0 0 0 16px', padding: 0, fontSize: 12, color: 'var(--muted)' }}>
            <li>All registered students &amp; dataset photos</li>
            <li>All encrypted facial biometric embeddings</li>
            <li>Subjects, timetables, cameras, buildings &amp; user accounts</li>
          </ul>
        </div>

        {error && (
          <div style={{ color: '#f87171', fontSize: 12, marginBottom: 10 }}>{error}</div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-danger" disabled={busy} onClick={() => void handleConfirmReset()}>
            <RotateCcw size={13} /> {busy ? 'Clearing Data…' : 'Confirm Reset Data'}
          </button>
        </div>
      </div>
    </div>
  )
}
