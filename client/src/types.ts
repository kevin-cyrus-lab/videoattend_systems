export type User = {
  id: number
  email?: string
  name: string
  role:
    | 'admin'
    | 'super_admin'
    | 'campus_admin'
    | 'security_operator'
    | 'faculty'
    | 'attendance_reviewer'
    | 'reviewer'
    | 'auditor'
    | string
  department?: string
  permissions?: string[]
}

export type CameraLiveState = {
  camera_uid?: string
  role: 'entry' | 'exit' | string
  name?: string
  ip_address?: string
  status: string
  diagnostic_state?: string
  stale_stream?: boolean
  frame_freshness_ms?: number | null
  codec_detected?: string
  transport?: string
  running?: boolean
  fps?: number
  processing_fps?: number
  latency_ms?: number
  decode_ms?: number
  p95_decode_ms?: number
  connect_ms?: number | null
  first_frame_ms?: number | null
  dropped_frames?: number
  active_consumers?: number
  connection_profile?: string
  hw_accel_active?: boolean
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
  id?: number
  camera_uid?: string
  role: 'entry' | 'exit' | string
  name: string
  manufacturer?: string
  model?: string
  serial_number?: string
  ip_address: string
  port: number
  stream_path: string
  substream_path?: string
  onvif_endpoint?: string
  protocol?: string
  has_credentials: number | boolean
  enabled: number | boolean
  attendance_eligible?: number | boolean
  recording_policy?: string
  physical_location?: string
  direction?: string
  building_id?: number
  building_name?: string
  floor_id?: number
  floor_name?: string
  room_id?: number
  room_name?: string
  room_code?: string
  management_ip?: string | null
  subnet_mask?: string
  gateway?: string | null
  transport?: 'tcp' | 'udp' | string
  codec_preference?: 'auto' | 'h264' | 'h265' | string
  connect_timeout_ms?: number
  read_timeout_ms?: number
  status?: string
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
  room_id?: number | null
  room_code?: string
  room_name?: string
  entry_count?: number
  exit_count?: number
  unknown_count?: number
  currently_inside?: number
}

export type ConcurrentClassroomState = {
  session: SessionItem
  summary: OccupancySummary
  cameras: CameraConfigItem[]
  recentEvents: LiveEventRow[]
  insideRoster: Array<{
    roll: number
    name: string
    reg_no?: string
    last_entry_at?: string | null
    last_confidence?: number
  }>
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
  concurrentSessions?: ConcurrentClassroomState[]
  rooms?: Array<{ id: number; code: string; name: string; room_type?: string; department?: string }>
  summary: OccupancySummary
  recentEvents: LiveEventRow[]
  timeline: TimelinePoint[]
  cameras: CameraConfigItem[]
  campusStats?: {
    totalCameras: number
    onlineCameras: number
    offlineCameras: number
    errorCameras: number
    activeRecordings: number
    activeSessionsCount: number
    openReviewCases: number
    spoofAlertsOpen?: number
    multiSampleStudents?: number
    staffSubmissionsToday: number
    buildingsCount: number
  }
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

export type DiagnosticCheckItem = {
  ok: boolean
  detail?: string
  latency_ms?: number
}

export type DiagnosticsReport = {
  role?: string
  scope?: string
  overall_status: string
  overall_state?: string
  diagnosis_code: string
  transport?: string
  codec_preference?: string
  subnet_analysis?: {
    management_ip?: string | null
    rtsp_ip?: string
    rtsp_port?: number
    subnet_mask?: string
    gateway?: string | null
    camera_subnet_cidr?: string | null
    local_same_subnet?: boolean
    routing_mode?: string
    local_interfaces?: Array<{ interface: string; ip: string; cidr?: string | null }>
    note?: string
    warnings?: string[]
  }
  tcp_check?: { reachable?: boolean; detail?: string; latency_ms?: number }
  rtsp_check?: { ok?: boolean; auth_scheme?: string; auth_ok?: boolean; codecs?: string[]; detail?: string }
  decoder_check?: { ok?: boolean; status_code?: string; resolution?: string; latency_ms?: number; detail?: string }
  ffmpeg?: {
    opencv_version?: string
    opencv_ffmpeg_available?: boolean
    ffmpeg_cli_available?: boolean
    h264_decoder_available?: boolean
    h265_decoder_available?: boolean
    note?: string
  }
  checks?: Record<string, DiagnosticCheckItem>
  recommended_camera_profile?: Record<string, string | number>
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

export type CampusBuilding = {
  id: number
  campus_id: number
  code: string
  name: string
  floors_count: number
  status: string
  map_x: number
  map_y: number
}

export type CampusFloor = {
  id: number
  building_id: number
  floor_number: number
  name: string
}

export type CampusRoom = {
  id: number
  floor_id: number
  building_id: number
  code: string
  name: string
  room_type: string
  department: string
  capacity: number
  map_x: number
  map_y: number
}

export type CameraGroupItem = {
  id: number
  name: string
  group_type: string
  description?: string
  building_id?: number | null
  department?: string
  camera_uids: string[]
}

export type CameraLayoutItem = {
  id: number
  name: string
  grid_mode: '1x1' | '1x2' | '2x2' | '3x3' | '4x4' | string
  tiles: string[]
}

export type CampusHierarchyResponse = {
  campuses: Array<{ id: number; code: string; name: string; timezone: string; address: string }>
  buildings: CampusBuilding[]
  floors: CampusFloor[]
  rooms: CampusRoom[]
  cameras: CameraConfigItem[]
  groups: CameraGroupItem[]
}

export type ClassScheduleItem = {
  id: number
  subject_id: number
  subject_name?: string
  class_name: string
  department: string
  faculty_user_id?: number | null
  faculty_name?: string
  room_id?: number | null
  room_name?: string
  room_code?: string
  day_of_week: string
  start_time: string
  end_time: string
  period: number
}

export type StaffVerificationCandidate = {
  roll: number
  name: string
  reg_no: string
  student_id: string
  best_confidence: number
  face_quality: number
  seen_frames: number
}

export type StaffVerificationItem = {
  id: number
  submission_uid: string
  session_id: number | null
  subject_id: number | null
  subject_name?: string
  subject_class?: string
  session_name?: string
  staff_user_id: number
  staff_name: string
  classroom_label: string
  duration_sec: number
  file_size_bytes: number
  mime_type?: string
  sha256_hash: string
  duplicate_of_uid?: string | null
  submitted_at: string
  processing_status: string
  ai_quality_status: string
  detected_faces_count: number
  candidate_matches: StaffVerificationCandidate[]
  ai_summary?: {
    duration_sec?: number
    resolution?: string
    avg_luma?: number
    lighting_status?: string
    quality_status?: string
    max_simultaneous_faces?: number
    usable_face_frames?: number
    limitations?: string[]
  } | null
  outcome: string
  review_decision?: string | null
  decision_reason?: string | null
  reviewed_by?: string | null
  reviewed_at?: string | null
}

export type ReviewCaseItem = {
  id: number
  case_uid: string
  session_id: number | null
  case_type: string
  severity: 'low' | 'medium' | 'high' | string
  camera_uid?: string | null
  camera_name?: string
  camera_location?: string
  event_uid?: string | null
  unknown_uid?: string | null
  staff_verification_id?: number | null
  staff_submission_uid?: string
  staff_name?: string
  staff_duration_sec?: number
  student_roll?: number | null
  student_name?: string
  student_reg_no?: string
  student_class?: string
  student_dept?: string
  student_photo?: string | null
  confidence: number
  face_quality: number
  lighting_status?: string
  snapshot_path?: string | null
  reference_photo?: string | null
  status: string
  resolution_decision?: string | null
  resolution_reason?: string | null
  resolved_by?: string | null
  resolved_at?: string | null
  created_at: string
  session_name?: string
}

export type ReviewCaseHistoryItem = {
  id: number
  case_id: number
  action: string
  previous_status?: string
  new_status?: string
  previous_roll?: number | null
  new_roll?: number | null
  reason: string
  actor_name: string
  actor_role?: string
  created_at: string
}

export type RecordingItem = {
  id: number
  recording_uid: string
  camera_uid: string
  camera_name?: string
  camera_role?: string
  session_id?: number | null
  session_name?: string
  recording_type: string
  trigger_source?: string
  duration_sec: number
  file_size_bytes: number
  sha256_hash?: string
  started_at: string
  bookmarked: number
  bookmark_note?: string | null
  thumbnail_name?: string | null
}

export type RetentionPolicyItem = {
  policy_key: string
  label: string
  category: string
  retention_days: number
  auto_delete: number
  encrypt_at_rest: number
  description?: string
  updated_by?: string
  updated_at: string
}

export type ManagedUserItem = {
  id: number
  email: string
  name: string
  role: string
  department?: string
  phone?: string
  status?: string
  last_login_at?: string | null
  permissions?: string[]
}

export type InfrastructureResponse = {
  aiOnline: boolean
  infrastructure?: {
    evaluated_at: string
    active_media_backend: string
    components: Array<{
      id: string
      name: string
      license: string
      installed_binary: boolean
      running: boolean
      recommended_role: string
      hardware_notes: string
    }>
    mediamtx_sample_yml?: string
  } | null
  storage?: {
    media_mb: number
    recordings_count: number
    staff_videos_count: number
  }
}
