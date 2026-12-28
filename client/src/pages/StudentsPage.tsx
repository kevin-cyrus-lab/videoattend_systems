import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Fingerprint, Plus, RefreshCw, Search, Shield, Trash2, Upload } from 'lucide-react'
import { apiFetch, PHOTO_BASE } from '../api'
import type { BiometricSample, StudentRecord } from '../types'

type Props = {
  token: string
  isAdmin: boolean
}

export default function StudentsPage({ token, isAdmin }: Props) {
  const [students, setStudents] = useState<StudentRecord[]>([])
  const [q, setQ] = useState('')
  const [clsFilter, setClsFilter] = useState('All')
  const [msg, setMsg] = useState('')
  const [showAdd, setShowAdd] = useState(false)
  const [form, setForm] = useState({ roll: '', student_id: '', reg_no: '', name: '', cls: 'CSE-A', dept: 'CSE', year: 'Second Year' })
  const [enrollStudent, setEnrollStudent] = useState<StudentRecord | null>(null)
  const [biometrics, setBiometrics] = useState<BiometricSample[]>([])
  const [sampleLabel, setSampleLabel] = useState('front_neutral')
  const [saveProfile, setSaveProfile] = useState(true)
  const [enrolling, setEnrolling] = useState(false)
  const [enrollMsg, setEnrollMsg] = useState('')
  const [dupConfirm, setDupConfirm] = useState<File | null>(null)
  const csvRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    try {
      const d = await apiFetch<StudentRecord[]>('/students', token)
      if (Array.isArray(d)) setStudents(d)
    } catch {
      // ignore
    }
  }, [token])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function createStudent() {
    setMsg('')
    try {
      await apiFetch('/students', token, {
        method: 'POST',
        body: JSON.stringify({ ...form, roll: Number(form.roll) }),
      })
      setShowAdd(false)
      setForm({ roll: '', student_id: '', reg_no: '', name: '', cls: 'CSE-A', dept: 'CSE', year: 'Second Year' })
      setMsg('Student registered successfully.')
      void load()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to register student')
    }
  }

  async function toggleActive(roll: number) {
    await apiFetch(`/students/${roll}/deactivate`, token, { method: 'PATCH' })
    void load()
  }

  async function deleteStudent(roll: number, name: string) {
    if (!confirm(`Delete ${name} (Roll ${roll}) and purge all biometric embeddings?`)) return
    await apiFetch(`/students/${roll}`, token, { method: 'DELETE' })
    setMsg(`Deleted Roll ${roll} and purged biometric templates.`)
    void load()
  }

  async function syncAI() {
    setMsg('Syncing biometric templates to AI engine...')
    try {
      const r = await apiFetch<{ count: number; templates: number }>('/ai/sync-students', token, { method: 'POST' })
      setMsg(`Synced ${r.count} students (${r.templates} biometric templates) to AI engine.`)
      void load()
    } catch (err) {
      setMsg(`Sync error: ${err instanceof Error ? err.message : 'AI offline'}`)
    }
  }

  async function importCsv(file: File | undefined) {
    if (!file) return
    const text = await file.text()
    const lines = text.split('\n').filter((l) => l.trim())
    const header = lines[0].split(',').map((h) => h.trim().toLowerCase())
    const rows = lines.slice(1).map((line) => {
      const vals = line.split(',')
      const obj: Record<string, string> = {}
      header.forEach((h, i) => { obj[h] = vals[i]?.trim() || '' })
      return {
        roll: Number(obj.roll || 0),
        student_id: obj.student_id || '',
        reg_no: obj.reg_no || '',
        name: obj.name || '',
        dept: obj.dept || 'CSE',
        year: obj.year || 'Second Year',
        class: obj.class || 'CSE-A',
      }
    }).filter((r) => r.roll && r.name)
    const r = await apiFetch<{ added: number; skipped: number }>('/students/import', token, { method: 'POST', body: JSON.stringify({ rows }) })
    setMsg(`Imported ${r.added} students (${r.skipped} skipped).`)
    void load()
  }

  async function openEnrollment(st: StudentRecord) {
    setEnrollStudent(st)
    setEnrollMsg('')
    setDupConfirm(null)
    try {
      const r = await apiFetch<{ templates: BiometricSample[] }>(`/students/${st.roll}/biometrics`, token)
      setBiometrics(r.templates || [])
    } catch {
      setBiometrics([])
    }
  }

  async function uploadSample(file: File, confirmDuplicate = false) {
    if (!enrollStudent) return
    setEnrolling(true)
    setEnrollMsg('')
    try {
      const fd = new FormData()
      fd.append('photo', file)
      fd.append('sample_label', sampleLabel)
      fd.append('save_as_profile', String(saveProfile))
      if (confirmDuplicate) fd.append('confirm_duplicate', 'true')
      const res = await apiFetch<{ quality_score: number; blur_score: number; lighting_status: string }>(
        `/students/${enrollStudent.roll}/enroll`,
        token,
        { method: 'POST', body: fd }
      )
      setEnrollMsg(`Enrolled sample! Quality: ${res.quality_score}/100, Sharpness: ${res.blur_score}, Lighting: ${res.lighting_status}`)
      setDupConfirm(null)
      void openEnrollment(enrollStudent)
      void load()
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Enrollment failed'
      if (message.toLowerCase().includes('closely matches')) {
        setDupConfirm(file)
      }
      setEnrollMsg(message)
    } finally {
      setEnrolling(false)
    }
  }

  async function deleteTemplate(templateId: number) {
    if (!enrollStudent) return
    await apiFetch(`/students/${enrollStudent.roll}/biometrics/${templateId}`, token, { method: 'DELETE' })
    void openEnrollment(enrollStudent)
    void load()
  }

  async function updateConsent(status: string) {
    if (!enrollStudent) return
    await apiFetch(`/students/${enrollStudent.roll}/consent`, token, {
      method: 'PATCH',
      body: JSON.stringify({ consent_status: status }),
    })
    const updated = { ...enrollStudent, consent_status: status }
    setEnrollStudent(updated)
    void openEnrollment(updated)
    void load()
  }

  const filtered = students.filter((s) => {
    if (clsFilter !== 'All' && s.class !== clsFilter) return false
    return `${s.roll} ${s.name} ${s.reg_no || ''} ${s.student_id || ''}`.toLowerCase().includes(q.toLowerCase())
  })

  return (
    <div>
      {msg && <div className="panel" style={{ padding: '10px 14px', borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' }}>{msg}</div>}

      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title">Registered Students &amp; Biometric Directory ({filtered.length})</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {isAdmin && (
              <>
                <button className="btn btn-primary btn-sm" onClick={() => setShowAdd(true)}>
                  <Plus size={13} /> Register Student
                </button>
                <input ref={csvRef} type="file" accept=".csv" style={{ display: 'none' }} onChange={(e) => { void importCsv(e.target.files?.[0]) }} />
                <button className="btn btn-sm" onClick={() => csvRef.current?.click()}>
                  <Upload size={13} /> Import CSV
                </button>
                <button className="btn btn-emerald btn-sm" onClick={syncAI}>
                  <RefreshCw size={13} /> Sync AI Gallery
                </button>
              </>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
          <div style={{ flex: 2, minWidth: 220, position: 'relative' }}>
            <Search size={13} style={{ position: 'absolute', left: 10, top: 10, color: '#64748b' }} />
            <input placeholder="Search by name, roll, reg no..." value={q} onChange={(e) => setQ(e.target.value)} style={{ paddingLeft: 30 }} />
          </div>
          <select value={clsFilter} onChange={(e) => setClsFilter(e.target.value)} style={{ width: 160 }}>
            <option value="All">All Classes</option>
            <option value="CSE-A">CSE-A</option>
            <option value="CSE-B">CSE-B</option>
            <option value="CSE-C">CSE-C</option>
          </select>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Photo</th>
                <th>Roll</th>
                <th>Student ID / Reg No</th>
                <th>Full Name</th>
                <th>Dept / Class</th>
                <th>Biometrics</th>
                <th>Consent</th>
                <th>Status</th>
                {isAdmin && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {filtered.map((s) => (
                <tr key={s.roll} style={{ opacity: s.active === 0 ? 0.55 : 1 }}>
                  <td>
                    {s.photo ? (
                      <img src={`${PHOTO_BASE}/${s.photo}`} style={{ width: 34, height: 34, borderRadius: 6, objectFit: 'cover' }} alt={s.name} />
                    ) : (
                      <div style={{ width: 34, height: 34, borderRadius: 6, background: '#e2e8f0', color: 'var(--dim)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12 }}>—</div>
                    )}
                  </td>
                  <td className="mono">{s.roll}</td>
                  <td className="mono" style={{ fontSize: 11 }}>{s.student_id}<br />{s.reg_no || '—'}</td>
                  <td style={{ fontWeight: 600 }}>{s.name}</td>
                  <td>{s.dept} · {s.class}</td>
                  <td>
                    <span className={`badge ${(s.enrolled_samples || s.biometric_count || 0) > 0 ? 'badge-ok' : 'badge-warn'}`}>
                      {s.enrolled_samples || s.biometric_count || (s.photo ? 'Photo cached' : '0 samples')}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${s.consent_status === 'revoked' ? 'badge-err' : 'badge-neutral'}`}>
                      {s.consent_status || 'granted'}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${s.active !== 0 ? 'badge-ok' : 'badge-err'}`}>
                      {s.active !== 0 ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  {isAdmin && (
                    <td>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button className="btn btn-sm btn-primary" onClick={() => { void openEnrollment(s) }}>
                          <Fingerprint size={12} /> Enroll
                        </button>
                        <button className="btn btn-sm" onClick={() => { void toggleActive(s.roll) }}>
                          {s.active !== 0 ? 'Deactivate' : 'Activate'}
                        </button>
                        <button className="btn btn-sm btn-danger" onClick={() => { void deleteStudent(s.roll, s.name) }}>
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showAdd && (
        <div className="modal-backdrop" onClick={() => setShowAdd(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <h3 className="panel-title">Register New Student</h3>
            <label className="field-label">Roll Number</label>
            <input type="number" value={form.roll} onChange={(e) => setForm({ ...form, roll: e.target.value })} />
            <label className="field-label">Student ID</label>
            <input placeholder="e.g. SRM-075" value={form.student_id} onChange={(e) => setForm({ ...form, student_id: e.target.value })} />
            <label className="field-label">Register Number</label>
            <input value={form.reg_no} onChange={(e) => setForm({ ...form, reg_no: e.target.value })} />
            <label className="field-label">Full Name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <div className="grid-2">
              <div>
                <label className="field-label">Department</label>
                <input value={form.dept} onChange={(e) => setForm({ ...form, dept: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Class / Section</label>
                <select value={form.cls} onChange={(e) => setForm({ ...form, cls: e.target.value })}>
                  {['CSE-A', 'CSE-B', 'CSE-C'].map((c) => <option key={c}>{c}</option>)}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setShowAdd(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => { void createStudent() }}><Check size={13} /> Save Student</button>
            </div>
          </div>
        </div>
      )}

      {enrollStudent && (
        <div className="modal-backdrop" onClick={() => setEnrollStudent(null)}>
          <div className="modal-box" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
            <div className="panel-header">
              <h3 className="panel-title"><Fingerprint size={16} /> Biometric Enrollment — {enrollStudent.name} (Roll {enrollStudent.roll})</h3>
              <button className="btn btn-sm" onClick={() => setEnrollStudent(null)}>Close</button>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 10, background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, marginBottom: 12 }}>
              <div style={{ fontSize: 12 }}>
                <Shield size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                Biometric Consent Status: <strong>{enrollStudent.consent_status || 'granted'}</strong>
              </div>
              <select style={{ width: 150 }} value={enrollStudent.consent_status || 'granted'} onChange={(e) => { void updateConsent(e.target.value) }}>
                <option value="granted">Granted</option>
                <option value="pending">Pending</option>
                <option value="revoked">Revoked (Purge)</option>
              </select>
            </div>

            <div style={{ padding: 12, background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, marginBottom: 12 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>Enroll New Face Sample (AES-256-GCM Encrypted Template)</div>
              <div className="grid-2" style={{ marginBottom: 8 }}>
                <div>
                  <label className="field-label">Sample Pose Label</label>
                  <select value={sampleLabel} onChange={(e) => setSampleLabel(e.target.value)}>
                    <option value="front_neutral">Front Neutral</option>
                    <option value="with_mask">Wearing Face Mask</option>
                    <option value="cooling_glass">Sunglasses / Cooling Glass</option>
                    <option value="with_cap">Wearing Cap / Hat</option>
                    <option value="slight_left">Slight Left Angle</option>
                    <option value="slight_right">Slight Right Angle</option>
                    <option value="low_light">Low-Light / Alternate Lighting</option>
                  </select>
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, paddingBottom: 4 }}>
                  <input id="saveProf" type="checkbox" checked={saveProfile} onChange={(e) => setSaveProfile(e.target.checked)} style={{ width: 16 }} />
                  <label htmlFor="saveProf" style={{ fontSize: 12, color: 'var(--muted)' }}>Set as authorized profile thumbnail</label>
                </div>
              </div>
              <input
                type="file"
                accept="image/*"
                disabled={enrolling || enrollStudent.consent_status === 'revoked'}
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) void uploadSample(f, false)
                }}
              />
              {enrollMsg && (
                <div style={{ marginTop: 8, fontSize: 12, color: enrollMsg.startsWith('Enrolled') ? '#059669' : '#b45309' }}>
                  {enrollMsg}
                </div>
              )}
              {dupConfirm && (
                <div style={{ marginTop: 8 }}>
                  <button className="btn btn-sm btn-danger" onClick={() => { void uploadSample(dupConfirm, true) }}>
                    Override Duplicate Warning &amp; Enroll Anyway
                  </button>
                </div>
              )}
            </div>

            <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 6 }}>Enrolled Templates ({biometrics.length})</div>
            {biometrics.length === 0 ? (
              <div style={{ fontSize: 12, color: '#64748b' }}>No encrypted biometric templates stored yet. Click &quot;Sync AI Gallery&quot; or upload a sample above.</div>
            ) : (
              <table>
                <thead>
                  <tr><th>Label</th><th>Quality</th><th>Sharpness</th><th>Face px</th><th>Actions</th></tr>
                </thead>
                <tbody>
                  {biometrics.map((b) => (
                    <tr key={b.id}>
                      <td>{b.sample_label}</td>
                      <td className="mono">{b.quality_score}/100</td>
                      <td className="mono">{b.blur_score}</td>
                      <td className="mono">{b.face_size}px</td>
                      <td>
                        <button className="btn btn-sm btn-danger" onClick={() => { void deleteTemplate(b.id) }}>
                          <Trash2 size={11} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
