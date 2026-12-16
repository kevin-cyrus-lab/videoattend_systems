export type User = {
  id: number
  email?: string
  name: string
  role: 'admin' | 'faculty' | 'reviewer' | string
}

export type CameraLiveState = {
  role: 'entry' | 'exit' | string
  name?: string
  ip_address?: string
  status: string
  running?: boolean
  fps?: number
  processing_fps?: number
  latency_ms?: number
  resolution?: string
  last_frame_at?: string | null
  reconnect_attempts?: number
  next_retry_in_s?: number
  faces_detected?: number
  lighting_status?: string
  mean_luma?: number
  last_error?: string
  tracks?: {
    total_tracks: number
    known_tracks: number
    unknown_tracks: number
  }
}

export type CameraConfigItem = {
  role: 'entry' | 'exit' | string
  name: string
  ip_address: string
  port: number
  stream_path: string
  has_credentials: number | boolean
  enabled: number | boolean
  masked_url: string
  live?: CameraLiveState
}

export type SessionItem = {
  id: number
  class: string
  subject_id: number
  subject?: string
  faculty?: string
  period: number
  date: string
  status: string
  created_by?: string
  session_name?: string
  operator_name?: string
  active_started_at?: string
  ended_at?: string
  is_test_session?: number
  entry_count?: number
  exit_count?: number
  unknown_count?: number
  currently_inside?: number
}

export type OccupancySummary = {
  sessionId: number | null
  totalRegistered: number
  attendedStudents: number
  registeredInside: number
  exitedCount: number
  uncertainCount: number
  totalEntries: number
  totalExits: number
  unknownEntryTracks: number
  unknownExitTracks: number
  unknownUniqueTracks: number
  unknownInsideEstimate: number
  unreviewedUnknowns: number
  currentlyInsideTotalEstimate: number
  attendancePct: number
}

export type LiveEventRow = {
  id: number
  roll: number | null
  name: string
  reg_no: string
  camera_role: 'entry' | 'exit' | string
  event_type: string
  track_id?: string
  confidence: number
  lighting_status?: string
  liveness_flag?: string
  event_status: string
  occurred_at: string
  is_unknown: number
}

export type TimelinePoint = {
  time?: string
  bucket?: string
  entries: number
  exits: number
  occupancy?: number
}

export type OverviewResponse = {
  activeSession: SessionItem | null
  displaySession?: SessionItem | null
  summary: OccupancySummary
  recentEvents: LiveEventRow[]
  timeline: TimelinePoint[]
  cameras: CameraConfigItem[]
  ai: {
    online: boolean
    loaded_students?: number
    loaded_templates?: number
    error?: string
    process?: {
      rss_mb?: number
      opencv_version?: string
    }
  }
  timezone: string
  testModeEnabled: boolean
  serverTimeUtc: string
}

export type StudentRecord = {
  id: number
  roll: number
  student_id: string
  reg_no: string
  name: string
  class: string
  dept: string
  year: string
  photo: string | null
  active: number
  consent_status?: string
  biometric_count?: number
  enrolled_samples?: number
}

export type BiometricSample = {
  id: number
  student_roll: number
  sample_label: string
  quality_score: number
  blur_score: number
  luma_score: number
  face_size: number
  created_at: string
}

export type AttendanceLedgerRow = {
  roll: number
  student_id: string
  reg_no: string
  name: string
  class: string
  dept: string
  first_entry_at: string | null
  last_exit_at: string | null
  entry_count: number
  exit_count: number
  last_confidence: number
  attendance_status: string
  review_reason?: string | null
  manual_reason?: string | null
  reviewed_by?: string | null
}

export type AttendanceResponse = {
  session: SessionItem | null
  rows: AttendanceLedgerRow[]
  allRowsForExport?: AttendanceLedgerRow[]
  total: number
  page: number
  limit: number
  summary: OccupancySummary | null
}

export type UnknownDetectionRow = {
  id: number
  unknown_uid: string
  session_id: number
  camera_role: 'entry' | 'exit' | string
  track_id: string
  first_seen_at: string
  last_seen_at: string
  observation_count: number
  best_confidence: number
  detection_confidence: number
  review_status: string
  associated_roll?: number | null
  associated_name?: string | null
  thumbnail_path?: string | null
}

export type UnknownStats = {
  uniqueTracks: number
  entryUnknowns: number
  exitUnknowns: number
  unreviewed: number
  flagged: number
  estimatedInside: number
}

export type DiagnosticsReport = {
  role?: string
  overall_status: string
  diagnosis_code: string
  subnet_analysis?: { note?: string }
  tcp_check?: { reachable?: boolean; detail?: string; latency_ms?: number }
  rtsp_check?: { ok?: boolean; detail?: string }
  decoder_check?: { ok?: boolean; detail?: string }
  recommendations?: string[]
}

export type EnhancePreviewData = {
  luma: number
  lighting_status: string
  would_auto_enhance: boolean
  original_b64: string
  enhanced_b64: string
}

export type SubjectItem = {
  id: number
  name: string
  faculty: string
  class: string
}

export type AnalyticsResponse = {
  targetSession: SessionItem | null
  totalStudents: number
  summary: OccupancySummary | null
  peakOccupancy: number
  occupancyTimeline: TimelinePoint[]
  lateArrivals: { onTime: number; late5to15: number; lateOver15: number }
  sessionAttendance: Array<{
    id: number
    label: string
    subject: string
    status: string
    attended: number
    total: number
    attendancePct: number
    unknowns: number
  }>
  unknownStats: {
    total_tracks: number
    entry_tracks: number
    exit_tracks: number
    dismissed: number
  }
  cameraUptime: Array<{
    camera_role: string
    checks: number
    healthy_checks: number
    avg_latency_ms: number
  }>
  falsePositiveReviewRatePct: number | null
}

export type SystemHealthResponse = {
  backend: { ok: boolean; uptime_s: number; rss_mb: number; node_version: string }
  database: { ok: boolean; students: number; biometricTemplates: number; attendanceEvents: number }
  ai: { ok: boolean; error?: string; process?: { opencv_version?: string; rss_mb?: number } }
  liveness: { status: string; note: string }
  logs: Array<{ id: number; level: string; component: string; message: string; created_at: string }>
  audit: Array<{ id: number; at: string; who: string; action: string }>
}

export type TestScenarioResponse = {
  ok: boolean
  testSessionId: number
  eventsProcessed: number
  summary: OccupancySummary
}
