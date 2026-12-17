import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Calendar,
  ClipboardList,
  History,
  Home,
  LogOut,
  Monitor,
  RefreshCw,
  RotateCcw,
  Square,
  Upload,
  UserCheck,
  Video,
} from 'lucide-react'
import { API_BASE, apiFetch, formatCampusDateTime, staffEvidenceVideoUrl } from '../api'
import { AlertBanner, StatusBadge } from '../components/ui'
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
  const submittingRef = useRef(false)

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment')
  const [cameraReady, setCameraReady] = useState(false)
  const [recording, setRecording] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null)
  const [recordedFileOverride, setRecordedFileOverride] = useState<File | null>(null)
  const [recordedPreviewUrl, setRecordedPreviewUrl] = useState<string>('')
  const [uploading, setUploading] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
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
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      try {
        recorderRef.current.stop()
      } catch {
        // Ignore inactive recorder stop
      }
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    setCameraReady(false)
    setRecording(false)
  }, [])

  function switchTab(nextTab: MobileTab) {
    if (nextTab !== 'record') {
      stopCameraStream()
    }
    setTab(nextTab)
  }

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
      }
      if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl)
    }
  }, [recordedPreviewUrl])

  async function initCamera(targetFacing = facingMode) {
    setErr('')
    stopCameraStream()
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setErr('Browser camera API unavailable on non-HTTPS origin. Use the mobile video file picker below.')
      return
    }
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: targetFacing, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false, // Institutional policy: audio disabled by default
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
    if (!streamRef.current || recording) return
    setErr('')
    setMsg('')
    setUploadResult(null)
    if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl)
    setRecordedBlob(null)
    setRecordedFileOverride(null)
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
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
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

  function uploadFormWithProgress(fd: FormData): Promise<{ ok: boolean; verification: StaffVerificationItem }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `${API_BASE}/staff/verifications/upload`)
      xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) {
          setUploadPct(Math.round((ev.loaded / ev.total) * 100))
        }
      }
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as { ok?: boolean; verification?: StaffVerificationItem; error?: string }
          if (xhr.status >= 200 && xhr.status < 300 && parsed.verification) {
            resolve({ ok: Boolean(parsed.ok), verification: parsed.verification })
          } else {
            reject(new Error(parsed.error || `Upload failed (${xhr.status})`))
          }
        } catch {
          reject(new Error(`Upload failed (${xhr.status})`))
        }
      }
      xhr.onerror = () => reject(new Error('Network interrupted during upload. Clip is kept locally so you can safely retry.'))
      xhr.send(fd)
    })
  }

  async function submitRecordedEvidence(overrideFile?: File) {
    if (submittingRef.current) return
    const targetFile = overrideFile || recordedFileOverride
    const fileToSend = targetFile || (recordedBlob ? new File([recordedBlob], `classroom_evidence_${Date.now()}.webm`, { type: recordedBlob.type || 'video/webm' }) : null)
    if (!fileToSend) return

    submittingRef.current = true
    setUploading(true)
    setUploadPct(0)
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

      const r = await uploadFormWithProgress(fd)
      setUploadResult(r.verification)
      setMsg('Evidence uploaded with server-side timestamp & SHA-256 verification.')
      setRecordedBlob(null)
      setRecordedFileOverride(null)
      stopCameraStream()
      await loadData()
    } catch (e) {
      if (overrideFile) setRecordedFileOverride(overrideFile)
      setErr(e instanceof Error ? e.message : 'Upload interrupted; tap Retry Submit below.')
    } finally {
      setUploading(false)
      submittingRef.current = false
    }
  }

  const activeSession = sessions.find((s) => s.status === 'active') || sessions[0] || null
  const pendingVerifications = verifications.filter((v) => !v.review_decision)
  const recordState = uploading ? 'UPLOADING' : recording ? 'RECORDING' : recordedPreviewUrl ? 'PREVIEW READY' : cameraReady ? 'CAMERA READY' : 'STANDBY'

  return (
    <div className="mobile-shell">
      <header className="mobile-topbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <div className="brand-mark" style={{ width: 26, height: 26, fontSize: 12 }}>CV</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>CampusVision Staff</div>
            <div style={{ fontSize: 10, color: 'var(--muted)' }}>{user.name} • {user.role.toUpperCase()}</div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {onSwitchToDesktop && (
            <button className="btn btn-sm" onClick={onSwitchToDesktop} title="Open Desktop Control Centre">
              <Monitor size={12} /> Desktop
            </button>
          )}
          <button className="btn btn-sm" onClick={() => setTab('profile')} aria-label="Profile">
            <UserCheck size={12} />
          </button>
        </div>
      </header>

      <main className="mobile-body">
        {err && <AlertBanner tone="err">{err}</AlertBanner>}
        {msg && <AlertBanner tone="ok">{msg}</AlertBanner>}

        {tab === 'home' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button className="mobile-cta-record" onClick={() => setTab('record')}>
              <Video size={20} />
              RECORD CLASSROOM EVIDENCE
            </button>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Current Class Session</h3>
                <StatusBadge label={activeSession?.status || 'idle'} tone={activeSession?.status === 'active' ? 'ok' : 'neutral'} />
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
                <div className="kpi-label">Today&apos;s Classes</div>
                <div className="kpi-value">{schedules.length}</div>
              </div>
              <div className="kpi-card" style={{ borderLeftColor: pendingVerifications.length > 0 ? 'var(--amber)' : 'var(--emerald)' }}>
                <div className="kpi-label">Pending Reviews</div>
                <div className="kpi-value">{pendingVerifications.length}</div>
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Recent Verification Status</h3>
                <button className="btn btn-sm" onClick={() => setTab('history')}>History</button>
              </div>
              {verifications.slice(0, 3).map((v) => (
                <div key={v.id} className="stat-tile" style={{ marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <strong>{v.classroom_label}</strong>
                    <StatusBadge label={v.outcome} tone={v.review_decision ? 'ok' : 'accent'} />
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 3 }}>
                    {v.candidate_matches.length} candidate(s) • {v.duration_sec}s • {formatCampusDateTime(v.submitted_at, timezone)}
                  </div>
                </div>
              ))}
              {verifications.length === 0 && (
                <div style={{ color: 'var(--dim)', fontSize: 12 }}>No classroom evidence submitted today.</div>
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
                  <StatusBadge label={`Period ${sc.period}`} tone="accent" />
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                  {sc.class_name} • {sc.room_name || 'Classroom'} • {sc.start_time} – {sc.end_time}
                </div>
                <button
                  className="btn btn-primary btn-sm"
                  style={{ marginTop: 10, width: '100%', padding: '9px 12px' }}
                  onClick={() => {
                    setSelectedSubjectId(String(sc.subject_id))
                    if (sc.room_name) setClassroomLabel(sc.room_name)
                    setTab('record')
                  }}
                >
                  <Video size={13} /> Record Evidence for Class
                </button>
              </div>
            ))}
          </div>
        )}

        {tab === 'record' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Classroom Corroboration Capture</h3>
                <StatusBadge label={recordState} tone={recording ? 'err' : uploading ? 'warn' : cameraReady ? 'ok' : 'neutral'} />
              </div>
              <p style={{ margin: '0 0 10px', fontSize: 11, color: 'var(--muted)' }}>
                15–30s sample • Rear camera default • Audio OFF • Uploads only on explicit Submit.
              </p>

              <label className="field-label">Selected Class &amp; Session</label>
              <select value={selectedSessionId} onChange={(e) => setSelectedSessionId(e.target.value)}>
                <option value="">General / Unlinked Classroom Sample</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>#{s.id} {s.subject || s.session_name} ({s.status})</option>
                ))}
              </select>

              <label className="field-label">Classroom / Zone</label>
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
                    <div style={{ marginTop: 8, fontSize: 12 }}>Tap Open Rear Camera below to preview</div>
                  </div>
                )}
                {recording && (
                  <div className="badge badge-err" style={{ position: 'absolute', top: 10, right: 10 }}>
                    REC {elapsedSec}s / 30s
                  </div>
                )}
              </div>

              {uploading && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 4 }}>
                    <span>Uploading &amp; running SHA-256 / AI inspection…</span>
                    <span className="mono">{uploadPct}%</span>
                  </div>
                  <div style={{ height: 6, background: 'var(--bg)', borderRadius: 4, overflow: 'hidden' }}>
                    <div style={{ width: `${uploadPct}%`, height: '100%', background: 'var(--accent-bright)', transition: 'width 0.15s' }} />
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                {!cameraReady && !recordedPreviewUrl && (
                  <button className="btn btn-primary" style={{ flex: 1, padding: '12px 14px' }} onClick={() => void initCamera()}>
                    <Video size={16} /> Open Camera
                  </button>
                )}
                {cameraReady && !recording && (
                  <>
                    <button className="btn btn-danger" style={{ flex: 1, padding: '12px 14px' }} onClick={startRecording}>
                      Start Recording
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        const next = facingMode === 'environment' ? 'user' : 'environment'
                        setFacingMode(next)
                        void initCamera(next)
                      }}
                    >
                      <RefreshCw size={14} /> Flip
                    </button>
                  </>
                )}
                {recording && (
                  <button className="btn btn-danger" style={{ flex: 1, padding: '12px 14px' }} onClick={stopRecording}>
                    <Square size={15} /> Stop ({elapsedSec}s)
                  </button>
                )}
                {(recordedBlob || recordedFileOverride) && !recording && (
                  <>
                    <button
                      className="btn btn-emerald"
                      style={{ flex: 1, padding: '12px 14px' }}
                      disabled={uploading}
                      onClick={() => void submitRecordedEvidence()}
                    >
                      {err ? <RotateCcw size={15} /> : <Upload size={15} />}
                      {uploading ? `Uploading ${uploadPct}%…` : err ? 'Retry Submit' : 'Submit Evidence'}
                    </button>
                    <button
                      className="btn"
                      disabled={uploading}
                      onClick={() => {
                        if (recordedPreviewUrl) URL.revokeObjectURL(recordedPreviewUrl)
                        setRecordedBlob(null)
                        setRecordedFileOverride(null)
                        setRecordedPreviewUrl('')
                        setErr('')
                        void initCamera()
                      }}
                    >
                      Retake
                    </button>
                  </>
                )}
              </div>

              <div style={{ borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 10 }}>
                <label className="field-label">Or Select Pre-Recorded Mobile Clip (iOS / Android Fallback)</label>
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
                    <StatusBadge label={uploadResult.ai_quality_status} tone="ok" />
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
                    Faces Detected: {uploadResult.detected_faces_count} • Matched Candidates: {uploadResult.candidate_matches.length}
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 6 }}>
                    {uploadResult.candidate_matches.map((m) => (
                      <StatusBadge key={m.roll} label={`${m.name} (${Math.round(m.best_confidence)}%)`} tone="accent" />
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
              {tab === 'review' ? `Pending Verification Reviews (${pendingVerifications.length})` : `Submission History (${verifications.length})`}
            </h3>
            {(tab === 'review' ? pendingVerifications : verifications).length === 0 ? (
              <div className="card" style={{ textAlign: 'center', padding: 28, color: 'var(--dim)' }}>
                {tab === 'review' ? 'All your submitted clips have been reviewed.' : 'No submitted verification clips yet.'}
              </div>
            ) : (
              (tab === 'review' ? pendingVerifications : verifications).map((v) => (
                <div key={v.id} className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{v.classroom_label}</strong>
                    <StatusBadge label={v.outcome} tone={v.review_decision ? 'ok' : 'accent'} />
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
                      <StatusBadge key={c.roll} label={`${c.name} (${Math.round(c.best_confidence)}%)`} tone="ok" />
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
              Privacy Policy: Classroom video samples are retained per campus policy for attendance corroboration only and never used for external model training.
            </p>
            <button className="btn btn-danger" style={{ width: '100%' }} onClick={onLogout}>
              <LogOut size={14} /> Sign Out
            </button>
          </div>
        )}
      </main>

      <nav className="mobile-bottom-nav">
        <button className={`mobile-nav-btn ${tab === 'home' ? 'active' : ''}`} onClick={() => switchTab('home')}>
          <Home size={18} />
          Home
        </button>
        <button className={`mobile-nav-btn ${tab === 'timetable' ? 'active' : ''}`} onClick={() => switchTab('timetable')}>
          <Calendar size={18} />
          Timetable
        </button>
        <button className={`mobile-nav-btn ${tab === 'record' ? 'active' : ''}`} onClick={() => switchTab('record')}>
          <Video size={18} />
          Record
        </button>
        <button className={`mobile-nav-btn ${tab === 'review' ? 'active' : ''}`} onClick={() => switchTab('review')}>
          <ClipboardList size={18} />
          Reviews
        </button>
        <button className={`mobile-nav-btn ${tab === 'history' ? 'active' : ''}`} onClick={() => switchTab('history')}>
          <History size={18} />
          History
        </button>
      </nav>
    </div>
  )
}
