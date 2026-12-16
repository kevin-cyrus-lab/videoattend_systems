import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Calendar,
  ClipboardList,
  History,
  Home,
  LogOut,
  Monitor,
  RefreshCw,
  Square,
  Upload,
  UserCheck,
  Video,
} from 'lucide-react'
import { apiFetch, formatCampusDateTime, staffEvidenceVideoUrl } from '../api'
import type {
  ClassScheduleItem,
  SessionItem,
  StaffVerificationItem,
  User,
} from '../types'

type Props = {
  token: string
  user: User
  ticket: string
  timezone: string
  onLogout: () => void
  onSwitchToDesktop?: () => void
}

type MobileTab = 'home' | 'timetable' | 'record' | 'review' | 'history' | 'profile'

export default function MobileStaffPortal({
  token,
  user,
  ticket,
  timezone,
  onLogout,
  onSwitchToDesktop,
}: Props) {
  const [tab, setTab] = useState<MobileTab>('home')
  const [schedules, setSchedules] = useState<ClassScheduleItem[]>([])
  const [sessions, setSessions] = useState<SessionItem[]>([])
  const [verifications, setVerifications] = useState<StaffVerificationItem[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<string>('')
  const [selectedSubjectId, setSelectedSubjectId] = useState<string>('')
  const [classroomLabel, setClassroomLabel] = useState('Classroom 101')

  // Live MediaRecorder camera state
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment')
  const [cameraReady, setCameraReady] = useState(false)
  const [recording, setRecording] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null)
  const [recordedPreviewUrl, setRecordedPreviewUrl] = useState<string>('')
  const [uploading, setUploading] = useState(false)
  const [uploadResult, setUploadResult] = useState<StaffVerificationItem | null>(null)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')

  const loadData = useCallback(async () => {
    try {
      const [tt, sv] = await Promise.all([
        apiFetch<{ schedules: ClassScheduleItem[]; sessions: SessionItem[] }>('/staff/timetable', token),
        apiFetch<{ verifications: StaffVerificationItem[] }>('/staff/verifications?mine=true', token),
      ])
      setSchedules(tt.schedules || [])
      setSessions(tt.sessions || [])
      setVerifications(sv.verifications || [])
      if (!selectedSessionId && tt.sessions?.length > 0) {
        const act = tt.sessions.find((s) => s.status === 'active') || tt.sessions[0]
        setSelectedSessionId(String(act.id))
        if (act.subject_id) setSelectedSubjectId(String(act.subject_id))
      }
      if (!selectedSubjectId && tt.schedules?.length > 0) {
        setSelectedSubjectId(String(tt.schedules[0].subject_id))
        if (tt.schedules[0].room_name) setClassroomLabel(tt.schedules[0].room_name)
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Unable to sync staff portal')
    }
  }, [token, selectedSessionId, selectedSubjectId])

  useEffect(() => {
    const t = setTimeout(() => { void loadData() }, 0)
    return () => clearTimeout(t)
  }, [loadData])

  const stopCameraStream = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    setCameraReady(false)
    setRecording(false)
  }, [])

  useEffect(() => {
    return () => {
      stopCameraStream()
      if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl)
    }
  }, [stopCameraStream, recordedPreviewUrl])

  async function initCamera() {
    setErr('')
    stopCameraStream()
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErr('Browser camera API unavailable on non-HTTPS origin. Use the file video picker below.')
      return
    }
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false, // Privacy rule: audio disabled by default
      })
      streamRef.current = media
      setCameraReady(true)
      if (videoRef.current) {
        videoRef.current.srcObject = media
      }
    } catch (e) {
      setErr(e instanceof Error ? `Camera permission denied or unavailable: ${e.message}` : 'Camera access failed')
    }
  }

  function startRecording() {
    if (!streamRef.current) return
    setErr('')
    setUploadResult(null)
    if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl)
    setRecordedBlob(null)
    setRecordedPreviewUrl('')
    chunksRef.current = []

    const mime = MediaRecorder.isTypeSupported('video/mp4')
      ? 'video/mp4'
      : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
        ? 'video/webm;codecs=vp8'
        : 'video/webm'

    const rec = new MediaRecorder(streamRef.current, { mimeType: mime })
    recorderRef.current = rec
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data)
    }
    rec.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mime })
      setRecordedBlob(blob)
      setRecordedPreviewUrl(URL.createObjectURL(blob))
      setRecording(false)
      if (timerRef.current) clearInterval(timerRef.current)
    }
    rec.start(500)
    setElapsedSec(0)
    setRecording(true)
    timerRef.current = setInterval(() => {
      setElapsedSec((prev) => {
        if (prev + 1 >= 30) {
          rec.stop()
          return 30
        }
        return prev + 1
      })
    }, 1000)
  }

  function stopRecording() {
    if (recorderRef.current && recording) {
      recorderRef.current.stop()
    }
  }

  async function submitRecordedEvidence(overrideFile?: File) {
    const fileToSend = overrideFile || (recordedBlob ? new File([recordedBlob], `classroom_evidence_${Date.now()}.webm`, { type: recordedBlob.type || 'video/webm' }) : null)
    if (!fileToSend) return
    setUploading(true)
    setErr('')
    setMsg('')
    try {
      const fd = new FormData()
      fd.append('video', fileToSend)
      if (selectedSessionId) fd.append('session_id', selectedSessionId)
      if (selectedSubjectId) fd.append('subject_id', selectedSubjectId)
      fd.append('classroom_label', classroomLabel)
      fd.append('duration_sec', String(elapsedSec || 15))
      fd.append('captured_client_at', new Date().toISOString())

      const r = await apiFetch<{ ok: boolean; verification: StaffVerificationItem }>(
        '/staff/verifications/upload',
        token,
        { method: 'POST', body: fd }
      )
      setUploadResult(r.verification)
      setMsg('Evidence submitted securely with server-side timestamp & SHA-256 verification.')
      stopCameraStream()
      await loadData()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Upload failed; clip retained locally so you can safely retry.')
    } finally {
      setUploading(false)
    }
  }

  const activeSession = sessions.find((s) => s.status === 'active') || sessions[0] || null

  return (
    <div className="mobile-shell">
      <header className="mobile-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <div className="brand-mark" style={{ width: 26, height: 26, fontSize: 12 }}>CV</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>CampusVision Staff Portal</div>
            <div style={{ fontSize: 10, color: 'var(--muted)' }}>{user.name} • {user.role.toUpperCase()}</div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {onSwitchToDesktop && (
            <button className="btn btn-sm" onClick={onSwitchToDesktop} title="Open Desktop Control Centre">
              <Monitor size={12} /> Desktop
            </button>
          )}
          <button className="btn btn-sm" onClick={() => setTab('profile')}>
            <UserCheck size={12} />
          </button>
        </div>
      </header>

      <main className="mobile-body">
        {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.45)', background: 'var(--rose-bg)', marginBottom: 12, color: '#fca5a5' }}>{err}</div>}
        {msg && <div className="card" style={{ borderColor: 'rgba(16,185,129,0.45)', background: 'var(--emerald-bg)', marginBottom: 12, color: '#6ee7b7' }}>{msg}</div>}

        {tab === 'home' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button className="mobile-cta-record" onClick={() => setTab('record')}>
              <Video size={20} />
              RECORD CLASSROOM EVIDENCE
            </button>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Active Class Session</h3>
                <span className={`badge ${activeSession?.status === 'active' ? 'badge-ok' : 'badge-neutral'}`}>
                  {activeSession?.status || 'idle'}
                </span>
              </div>
              {activeSession ? (
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15 }}>{activeSession.subject || activeSession.session_name}</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                    {activeSession.class} • Period {activeSession.period} • {activeSession.date}
                  </div>
                </div>
              ) : (
                <div style={{ color: 'var(--dim)', fontSize: 12 }}>No active session currently running.</div>
              )}
            </div>

            <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="kpi-card">
                <div className="kpi-label">Scheduled Classes</div>
                <div className="kpi-value">{schedules.length}</div>
              </div>
              <div className="kpi-card" style={{ borderLeftColor: 'var(--emerald)' }}>
                <div className="kpi-label">Submissions Logged</div>
                <div className="kpi-value">{verifications.length}</div>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Recent Evidence Submissions</h3>
                <button className="btn btn-sm" onClick={() => setTab('history')}>View All</button>
              </div>
              {verifications.slice(0, 3).map((v) => (
                <div key={v.id} className="stat-tile" style={{ marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <strong>{v.classroom_label}</strong>
                    <span className="badge badge-info">{v.outcome}</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 3 }}>
                    {v.candidate_matches.length} candidate(s) • {v.duration_sec}s • {formatCampusDateTime(v.submitted_at, timezone)}
                  </div>
                </div>
              ))}
              {verifications.length === 0 && (
                <div style={{ color: 'var(--dim)', fontSize: 12 }}>No submissions yet today.</div>
              )}
            </div>
          </div>
        )}

        {tab === 'timetable' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>My Class Timetable</h3>
            {schedules.map((sc) => (
              <div key={sc.id} className="card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>{sc.subject_name || 'Assigned Course'}</strong>
                  <span className="badge badge-info">Period {sc.period}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  {sc.class_name} • {sc.room_name || 'Classroom'} • {sc.start_time} – {sc.end_time}
                </div>
                <button
                  className="btn btn-primary btn-sm"
                  style={{ marginTop: 10, width: '100%' }}
                  onClick={() => {
                    setSelectedSubjectId(String(sc.subject_id))
                    if (sc.room_name) setClassroomLabel(sc.room_name)
                    setTab('record')
                  }}
                >
                  <Video size={13} /> Verify This Class
                </button>
              </div>
            ))}
          </div>
        )}

        {tab === 'record' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="card">
              <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>Record Classroom Corroboration Sample</h3>
              <p style={{ margin: '0 0 10px', fontSize: 11, color: 'var(--muted)' }}>
                Max 30 seconds • Video only (no background recording, audio disabled). Uploads explicitly when submitted.
              </p>

              <label className="field-label">Target Attendance Session</label>
              <select value={selectedSessionId} onChange={(e) => setSelectedSessionId(e.target.value)}>
                <option value="">General / Unlinked Classroom Sample</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>#{s.id} {s.subject || s.session_name} ({s.status})</option>
                ))}
              </select>

              <label className="field-label">Classroom / Room Verification</label>
              <input value={classroomLabel} onChange={(e) => setClassroomLabel(e.target.value)} />

              <div className="video-stage" style={{ marginTop: 12 }}>
                {recordedPreviewUrl ? (
                  <video src={recordedPreviewUrl} controls playsInline />
                ) : (
                  <video ref={videoRef} autoPlay muted playsInline style={{ display: cameraReady ? 'block' : 'none' }} />
                )}
                {!cameraReady && !recordedPreviewUrl && (
                  <div style={{ textAlign: 'center', padding: 16 }}>
                    <Video size={28} color="#475569" />
                    <div style={{ marginTop: 8, fontSize: 12 }}>Tap Open Phone Camera below to capture classroom scan</div>
                  </div>
                )}
                {recording && (
                  <div className="badge badge-err" style={{ position: 'absolute', top: 10, right: 10 }}>
                    REC {elapsedSec}s / 30s
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                {!cameraReady && !recordedPreviewUrl && (
                  <button className="btn btn-primary" style={{ flex: 1, padding: '11px 14px' }} onClick={() => void initCamera()}>
                    <Video size={15} /> Open Camera
                  </button>
                )}
                {cameraReady && !recording && (
                  <>
                    <button className="btn btn-danger" style={{ flex: 1, padding: '11px 14px' }} onClick={startRecording}>
                      Start 15-30s Recording
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))
                        void initCamera()
                      }}
                    >
                      <RefreshCw size={14} /> Flip
                    </button>
                  </>
                )}
                {recording && (
                  <button className="btn btn-danger" style={{ flex: 1, padding: '11px 14px' }} onClick={stopRecording}>
                    <Square size={14} /> Stop Recording ({elapsedSec}s)
                  </button>
                )}
                {recordedBlob && !recording && (
                  <>
                    <button
                      className="btn btn-emerald"
                      style={{ flex: 1, padding: '11px 14px' }}
                      disabled={uploading}
                      onClick={() => void submitRecordedEvidence()}
                    >
                      <Upload size={15} /> {uploading ? 'Analyzing & Uploading…' : 'Submit Verification Clip'}
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        setRecordedBlob(null)
                        setRecordedPreviewUrl('')
                        void initCamera()
                      }}
                    >
                      Retake
                    </button>
                  </>
                )}
              </div>

              <div style={{ borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 10 }}>
                <label className="field-label">Or Select Pre-Recorded Mobile Video File</label>
                <input
                  type="file"
                  accept="video/*"
                  capture="environment"
                  disabled={uploading}
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void submitRecordedEvidence(f)
                  }}
                />
              </div>

              {uploadResult && (
                <div className="stat-tile" style={{ marginTop: 12, borderColor: 'rgba(16,185,129,0.45)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
                    <span>AI Corroboration Summary</span>
                    <span className="badge badge-ok">{uploadResult.ai_quality_status}</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                    Faces Detected: {uploadResult.detected_faces_count} • Matched Candidates: {uploadResult.candidate_matches.length}
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 6 }}>
                    {uploadResult.candidate_matches.map((m) => (
                      <span key={m.roll} className="badge badge-info">{m.name} ({Math.round(m.best_confidence)}%)</span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {(tab === 'review' || tab === 'history') && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>
              {tab === 'review' ? 'Pending Attendance Evidence Reviews' : 'Submission History'}
            </h3>
            {verifications.length === 0 ? (
              <div className="card" style={{ textAlign: 'center', padding: 28, color: 'var(--dim)' }}>
                No submitted verification clips yet.
              </div>
            ) : (
              verifications.map((v) => (
                <div key={v.id} className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{v.classroom_label}</strong>
                    <span className="badge badge-info">{v.outcome}</span>
                  </div>
                  <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 2 }}>
                    {v.submission_uid} • {formatCampusDateTime(v.submitted_at, timezone)}
                  </div>
                  {ticket && (
                    <video
                      controls
                      playsInline
                      src={staffEvidenceVideoUrl(v.id, ticket)}
                      style={{ width: '100%', maxHeight: 190, marginTop: 8, background: '#000', borderRadius: 4 }}
                    />
                  )}
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                    {v.candidate_matches.map((c) => (
                      <span key={c.roll} className="badge badge-ok">{c.name} ({Math.round(c.best_confidence)}%)</span>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'profile' && (
          <div className="card">
            <h3 style={{ marginTop: 0 }}>Staff Account &amp; Institutional Policy</h3>
            <div className="stat-tile" style={{ marginBottom: 10 }}>
              <div><strong>Name:</strong> {user.name}</div>
              <div><strong>Role:</strong> {user.role}</div>
              <div><strong>Department:</strong> {user.department || 'CSE'}</div>
            </div>
            <p style={{ fontSize: 11, color: 'var(--muted)' }}>
              Privacy Policy: Classroom video samples are retained per campus policy for attendance verification only and never used for external model training.
            </p>
            <button className="btn btn-danger" style={{ width: '100%' }} onClick={onLogout}>
              <LogOut size={14} /> Sign Out
            </button>
          </div>
        )}
      </main>

      <nav className="mobile-bottom-nav">
        <button className={`mobile-nav-btn ${tab === 'home' ? 'active' : ''}`} onClick={() => setTab('home')}>
          <Home size={18} />
          Home
        </button>
        <button className={`mobile-nav-btn ${tab === 'timetable' ? 'active' : ''}`} onClick={() => setTab('timetable')}>
          <Calendar size={18} />
          Classes
        </button>
        <button className={`mobile-nav-btn ${tab === 'record' ? 'active' : ''}`} onClick={() => setTab('record')}>
          <Video size={18} />
          Record
        </button>
        <button className={`mobile-nav-btn ${tab === 'review' ? 'active' : ''}`} onClick={() => setTab('review')}>
          <ClipboardList size={18} />
          Review
        </button>
        <button className={`mobile-nav-btn ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
          <History size={18} />
          History
        </button>
      </nav>
    </div>
  )
}
