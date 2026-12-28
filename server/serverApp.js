const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')
const express = require('express')
const cors = require('cors')
const bcrypt = require('bcryptjs')
const jwt = require('jsonwebtoken')
const multer = require('multer')

const {
  getJwtSecret,
  getInternalSecret,
  encryptText,
  decryptText,
  encryptJson,
  maskRtspUrl,
  maskSecretsInText,
  isValidIpv4,
  isValidSubnetMask,
  isValidHostOrIp,
  parseRtspUrl,
  buildRtspUrl,
} = require('./crypto')
const { applyOccupancyEvent } = require('./db')
const {
  AI_BASE_URL,
  aiFetch,
  getAiStatus,
  pushSettingsToAi,
  pushTemplatesToAi,
  pushCameraConfigToAi,
} = require('./aiClient')
const {
  PHOTOS_DIR,
  TEST_VIDEOS_DIR,
  UNKNOWNS_DIR,
  getSetting,
  addSystemLog,
  getSessionOccupancySummary,
  processIncomingEvent,
  purgeExpiredUnknowns,
} = require('./attendanceService')
const {
  getRolePermissions,
  hasPermission,
  registerVmsRoutes,
} = require('./vmsRoutes')

function buildCorsOriginHandler() {
  const raw = (process.env.CLIENT_ORIGIN || '').trim()
  if (!raw || raw === '*') return true
  const allowed = raw.split(',').map((s) => s.trim()).filter(Boolean)
  return (origin, cb) => {
    if (!origin || allowed.includes(origin)) return cb(null, true)
    return cb(new Error('CORS origin not allowed'))
  }
}

function createApp(db, options = {}) {
  const app = express()
  const broadcast = options.broadcast || (() => {})
  const JWT_SECRET = getJwtSecret()
  const INTERNAL_SECRET = getInternalSecret()

  app.set('trust proxy', 1)
  app.use(cors({ origin: buildCorsOriginHandler(), credentials: true }))
  app.use(express.json({ limit: '15mb' }))

  const photosDir = PHOTOS_DIR
  const testVideosDir = TEST_VIDEOS_DIR
  fs.mkdirSync(photosDir, { recursive: true })
  fs.mkdirSync(testVideosDir, { recursive: true })
  app.use('/photos', express.static(photosDir))

  // In-memory cache of Edge AI agent state/snapshots pushed from campus LAN over HTTPS
  const edgeState = {
    updatedAt: 0,
    aiData: null,
    snapshots: new Map(), // camUid -> { jpg: Buffer, updatedAt: number }
  }
  app.locals.edgeState = edgeState

  const userName = (id) => {
    const u = db.prepare('SELECT name FROM users WHERE id=?').get(id)
    return u ? u.name : 'Unknown'
  }

  const addAudit = (who, action) => {
    db.prepare('INSERT INTO audit(at,who,action) VALUES(?,?,?)').run(new Date().toISOString(), who, action)
  }

  // ── Auth Middleware ───────────────────────────────────
  function auth(req, res, next) {
    try {
      const header = req.headers.authorization || ''
      const token = header.startsWith('Bearer ') ? header.slice(7) : ''
      req.user = jwt.verify(token, JWT_SECRET)
      next()
    } catch {
      res.status(401).json({ error: 'Authentication required' })
    }
  }

  function streamAuth(req, res, next) {
    try {
      const ticket = req.query.ticket
      if (ticket) {
        const decoded = jwt.verify(String(ticket), JWT_SECRET)
        if (decoded.purpose !== 'stream') throw new Error('Invalid stream ticket')
        req.user = decoded
        return next()
      }
      return auth(req, res, next)
    } catch {
      return res.status(401).json({ error: 'Valid stream ticket required' })
    }
  }

  function adminOnly(req, res, next) {
    if (!['admin', 'super_admin', 'campus_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Administrator access required' })
    }
    next()
  }

  function operatorOrAdmin(req, res, next) {
    if (!['admin', 'super_admin', 'campus_admin', 'security_operator', 'faculty', 'attendance_reviewer'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Operator or Administrator access required' })
    }
    next()
  }

  function internalOnly(req, res, next) {
    const hdr = req.headers['x-internal-secret']
    if (hdr && hdr === INTERNAL_SECRET) return next()
    // Also allow loopback if internal secret was passed in env or not yet pushed
    const ip = req.ip || ''
    if (!process.env.INTERNAL_SERVICE_SECRET && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) {
      return next()
    }
    return res.status(403).json({ error: 'Forbidden internal endpoint' })
  }

  function canAccessSession(req, sessionId) {
    const s = db.prepare(`
      SELECT s.*, sb.faculty, sb.name AS subject
      FROM sessions s LEFT JOIN subjects sb ON sb.id = s.subject_id
      WHERE s.id=?
    `).get(sessionId)
    if (!s) return null
    if (req.user.role === 'faculty' && s.faculty && s.faculty !== userName(req.user.id)) {
      // Allow faculty to view/manage sessions they created or are assigned to
      if (s.created_by !== userName(req.user.id) && s.operator_name !== userName(req.user.id)) {
        return null
      }
    }
    return s
  }

  // ── Multer Config ─────────────────────────────────────
  const upload = multer({
    dest: path.join(__dirname, 'uploads'),
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: (req, f, cb) =>
      f.mimetype.startsWith('video/') ? cb(null, true) : cb(new Error('Video file required')),
  })

  const photoUpload = multer({
    dest: photosDir,
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, f, cb) =>
      f.mimetype.startsWith('image/') ? cb(null, true) : cb(new Error('Image file required')),
  })

  const testVideoUpload = multer({
    dest: testVideosDir,
    limits: { fileSize: 250 * 1024 * 1024 },
    fileFilter: (req, f, cb) =>
      f.mimetype.startsWith('video/') ? cb(null, true) : cb(new Error('Video file required')),
  })

  // ══════════════════════════════════════════════════════
  // HEALTH & AUTH
  // ══════════════════════════════════════════════════════
  app.get('/api/ping', (req, res) => {
    res.json({ ok: true, service: 'videoattend-backend', timestamp: new Date().toISOString() })
  })

  app.post('/api/login', (req, res) => {
    const { email, password } = req.body || {}
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(email)
    if (!u || !bcrypt.compareSync(password || '', u.password)) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }
    if (u.status === 'disabled') {
      return res.status(403).json({ error: 'User account is disabled' })
    }
    try {
      db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(new Date().toISOString(), u.id)
    } catch {}
    const token = jwt.sign({ id: u.id, role: u.role, name: u.name }, JWT_SECRET, { expiresIn: '12h' })
    addAudit(u.name, `Logged in (${u.role})`)
    res.json({
      token,
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        department: u.department || 'CSE',
        permissions: getRolePermissions(u.role),
      },
    })
  })

  app.get('/api/auth/me', auth, (req, res) => {
    const u = db.prepare('SELECT id, email, name, role, department, status FROM users WHERE id=?').get(req.user.id)
    if (!u) return res.status(401).json({ error: 'User not found' })
    res.json({ user: { ...u, permissions: getRolePermissions(u.role) } })
  })

  app.post('/api/auth/stream-ticket', auth, (req, res) => {
    const ticket = jwt.sign(
      { id: req.user.id, role: req.user.role, purpose: 'stream' },
      JWT_SECRET,
      { expiresIn: '15m' }
    )
    res.json({ ticket })
  })

  // ══════════════════════════════════════════════════════
  // INTERNAL AI EVENT INGESTION
  // ══════════════════════════════════════════════════════
  app.get('/healthz', (req, res) => {
    res.json({ ok: true, service: 'campusvision-backend', ts: new Date().toISOString() })
  })

  app.post('/api/internal/edge-sync', internalOnly, (req, res) => {
    const { ai_status: aiData, snapshots } = req.body || {}
    edgeState.updatedAt = Date.now()
    if (aiData && typeof aiData === 'object') {
      edgeState.aiData = aiData
    }
    if (snapshots && typeof snapshots === 'object') {
      for (const [uid, b64] of Object.entries(snapshots)) {
        if (typeof b64 === 'string' && b64.length > 0) {
          edgeState.snapshots.set(uid, { jpg: Buffer.from(b64, 'base64'), updatedAt: Date.now() })
        }
      }
    }
    res.json({ ok: true })
  })

  app.post('/api/internal/events', internalOnly, (req, res) => {
    const result = processIncomingEvent(db, req.body || {})
    if (!result.ok) {
      return res.status(result.status || 400).json(result)
    }
    if (result.kind !== 'duplicate_suppressed') {
      broadcast('attendance_update', {
        kind: result.kind,
        sessionId: result.sessionId,
        event: result.event || null,
        unknown: result.unknown || null,
        occupancy: result.occupancy || null,
        summary: result.summary || null,
        timestamp: new Date().toISOString(),
      })
    }
    res.json(result)
  })

  // ══════════════════════════════════════════════════════
  // OVERVIEW
  // ══════════════════════════════════════════════════════
  app.get('/api/overview', auth, async (req, res) => {
    const requestedSessionId = req.query.session_id ? Number(req.query.session_id) : null
    const includeTest = req.query.include_test === 'true'
    let activeSession = null
    let displaySession = null
    if (requestedSessionId) {
      displaySession = db.prepare(`
        SELECT s.*, sb.name AS subject, sb.faculty
        FROM sessions s LEFT JOIN subjects sb ON sb.id = s.subject_id
        WHERE s.id=?
      `).get(requestedSessionId)
      if (displaySession && displaySession.status === 'active') {
        activeSession = displaySession
      }
    } else {
      activeSession = db.prepare(`
        SELECT s.*, sb.name AS subject, sb.faculty
        FROM sessions s LEFT JOIN subjects sb ON sb.id = s.subject_id
        WHERE s.status = 'active' ${includeTest ? '' : 'AND COALESCE(s.is_test_session,0)=0'}
        ORDER BY s.id DESC LIMIT 1
      `).get() || null
      displaySession = activeSession || db.prepare(`
        SELECT s.*, sb.name AS subject, sb.faculty
        FROM sessions s LEFT JOIN subjects sb ON sb.id = s.subject_id
        ${includeTest ? '' : 'WHERE COALESCE(s.is_test_session,0)=0'}
        ORDER BY s.id DESC LIMIT 1
      `).get() || null
    }

    const totalRegistered = db.prepare('SELECT COUNT(*) c FROM students WHERE active=1').get().c
    const summary = displaySession
      ? getSessionOccupancySummary(db, displaySession.id)
      : {
          sessionId: null,
          totalRegistered,
          attendedStudents: 0,
          registeredInside: 0,
          exitedCount: 0,
          uncertainCount: 0,
          totalEntries: 0,
          totalExits: 0,
          unknownEntryTracks: 0,
          unknownExitTracks: 0,
          unknownUniqueTracks: 0,
          unknownInsideEstimate: 0,
          unreviewedUnknowns: 0,
          currentlyInsideTotalEstimate: 0,
          attendancePct: 0,
        }

    const recentEvents = displaySession
      ? db.prepare(`
          SELECT id, student_roll AS roll, student_name AS name, reg_no, camera_role,
                 event_type, track_id, confidence, lighting_status, liveness_flag,
                 event_status, occurred_at, 0 AS is_unknown
          FROM attendance_events
          WHERE session_id=?
          UNION ALL
          SELECT id, associated_roll AS roll, 'Unregistered Person' AS name, '' AS reg_no, camera_role,
                 camera_role AS event_type, track_id, detection_confidence AS confidence,
                 lighting_status, 'unavailable' AS liveness_flag, review_status AS event_status,
                 last_seen_at AS occurred_at, 1 AS is_unknown
          FROM unknown_detections
          WHERE session_id=? AND review_status != 'dismissed'
          ORDER BY occurred_at DESC LIMIT 30
        `).all(displaySession.id, displaySession.id)
      : []

    // Hourly/interval timeline for active/latest session
    const timeline = displaySession
      ? db.prepare(`
          SELECT strftime('%H:%M', occurred_at) AS bucket,
                 SUM(CASE WHEN camera_role='entry' THEN 1 ELSE 0 END) AS entries,
                 SUM(CASE WHEN camera_role='exit' THEN 1 ELSE 0 END) AS exits
          FROM attendance_events
          WHERE session_id=?
          GROUP BY strftime('%Y-%m-%d %H:%M', occurred_at)
          ORDER BY occurred_at ASC
          LIMIT 40
        `).all(displaySession.id)
      : []

    const aiResRaw = await getAiStatus()
    const edgeFresh = Date.now() - edgeState.updatedAt < 15000 && edgeState.aiData
    const aiStatus = aiResRaw.ok ? aiResRaw : (edgeFresh ? { ok: true, data: { ...edgeState.aiData, mode: 'edge_push' } } : aiResRaw)
    let camConfigs = []
    try {
      camConfigs = db.prepare(`
        SELECT c.camera_uid, c.role, c.name, c.ip_address, c.port, c.stream_path, c.substream_path,
               c.has_credentials, c.enabled, c.management_ip, c.subnet_mask, c.gateway,
               c.transport, c.codec_preference, c.connect_timeout_ms, c.read_timeout_ms,
               c.physical_location, c.direction, c.building_id, c.floor_id, c.room_id,
               c.recording_policy, c.attendance_eligible, c.updated_at,
               b.name AS building_name, r.name AS room_name
        FROM cameras c
        LEFT JOIN buildings b ON b.id = c.building_id
        LEFT JOIN rooms r ON r.id = c.room_id
        ORDER BY CASE WHEN c.camera_uid='entry' THEN 0 WHEN c.camera_uid='exit' THEN 1 ELSE 2 END, c.id ASC
      `).all()
    } catch {
      camConfigs = db.prepare(`
        SELECT role AS camera_uid, role, name, ip_address, port, stream_path, has_credentials, enabled,
               management_ip, subnet_mask, gateway, transport, codec_preference,
               connect_timeout_ms, read_timeout_ms, updated_at
        FROM camera_configs
      `).all()
    }
    const aiCams = (aiStatus.ok && aiStatus.data && aiStatus.data.cameras) || {}

    const cameras = camConfigs.map((c) => {
      const uid = c.camera_uid || c.role
      return {
        ...c,
        camera_uid: uid,
        masked_url: c.has_credentials
          ? `rtsp://****:****@${c.ip_address}:${c.port}${c.stream_path}`
          : `rtsp://${c.ip_address}:${c.port}${c.stream_path}`,
        live: aiCams[uid] || aiCams[c.role] || {
          camera_uid: uid,
          role: c.role,
          name: c.name,
          ip_address: c.ip_address,
          status: aiStatus.ok ? 'disconnected' : 'ai_offline',
          fps: 0,
          processing_fps: 0,
          latency_ms: 0,
          resolution: '—',
          last_frame_at: null,
          reconnect_attempts: 0,
          faces_detected: 0,
        },
      }
    })

    const today = new Date().toISOString().slice(0, 10)
    const openReviewCases = db.prepare("SELECT COUNT(*) c FROM review_cases WHERE status IN ('open','in_review','more_evidence_requested','escalated')").get().c
    const spoofAlertsOpen = db.prepare("SELECT COUNT(*) c FROM review_cases WHERE case_type IN ('spoof_alert','static_spoof_flag') AND status IN ('open','in_review')").get().c
    const multiSampleStudents = db.prepare('SELECT COUNT(*) c FROM students WHERE active=1 AND COALESCE(biometric_count, 0) > 1').get().c
    const staffSubmissionsToday = db.prepare('SELECT COUNT(*) c FROM staff_verifications WHERE submitted_at >= ?').get(today).c
    const activeRecordings = db.prepare('SELECT COUNT(*) c FROM recordings').get().c
    const buildingsCount = db.prepare('SELECT COUNT(*) c FROM buildings').get().c
    const rooms = db.prepare('SELECT id, code, name, room_type, department FROM rooms ORDER BY id ASC').all()

    // Concurrent multi-classroom active sessions breakdown (each room tracked independently)
    const activeSessionsList = db.prepare(`
      SELECT s.*, sb.name AS subject, sb.faculty, r.code AS room_code, r.name AS room_name
      FROM sessions s
      LEFT JOIN subjects sb ON sb.id = s.subject_id
      LEFT JOIN rooms r ON r.id = s.room_id
      WHERE s.status = 'active' ${includeTest ? '' : 'AND COALESCE(s.is_test_session,0)=0'}
      ORDER BY COALESCE(s.room_id, 1) ASC, s.id ASC
    `).all()

    const concurrentSessions = activeSessionsList.map((s) => {
      const sSummary = getSessionOccupancySummary(db, s.id)
      const roomId = s.room_id || 1
      const sCameras = cameras.filter((c) => Number(c.room_id || 1) === Number(roomId))
      const sEvents = db.prepare(`
        SELECT id, student_roll AS roll, student_name AS name, reg_no, camera_role, camera_uid,
               event_type, track_id, confidence, lighting_status, liveness_flag,
               event_status, occurred_at, 0 AS is_unknown
        FROM attendance_events
        WHERE session_id=?
        UNION ALL
        SELECT id, associated_roll AS roll, 'Unregistered Person' AS name, '' AS reg_no, camera_role, camera_uid,
               camera_role AS event_type, track_id, detection_confidence AS confidence,
               lighting_status, 'unavailable' AS liveness_flag, review_status AS event_status,
               last_seen_at AS occurred_at, 1 AS is_unknown
        FROM unknown_detections
        WHERE session_id=? AND review_status != 'dismissed'
        ORDER BY occurred_at DESC LIMIT 15
      `).all(s.id, s.id)
      const insideRoster = db.prepare(`
        SELECT st.roll, st.name, st.reg_no, os.last_entry_at, os.last_confidence
        FROM occupancy_state os
        JOIN students st ON st.roll = os.student_roll
        WHERE os.session_id=? AND os.state='inside'
        ORDER BY os.last_entry_at DESC LIMIT 40
      `).all(s.id)
      return {
        session: s,
        summary: sSummary,
        cameras: sCameras,
        recentEvents: sEvents,
        insideRoster,
      }
    })

    const activeSessionsCount = activeSessionsList.length
    const onlineCameras = cameras.filter((c) => c.live?.status === 'connected').length
    const errorCameras = cameras.filter((c) => ['error', 'stream_unstable', 'network_unreachable', 'authentication_failed', 'decoder_unavailable'].includes(c.live?.status || c.live?.diagnostic_state || '')).length

    res.json({
      activeSession,
      displaySession,
      concurrentSessions,
      rooms,
      summary,
      recentEvents,
      timeline,
      cameras,
      campusStats: {
        totalCameras: cameras.length,
        onlineCameras,
        offlineCameras: Math.max(0, cameras.length - onlineCameras),
        errorCameras,
        activeRecordings,
        activeSessionsCount,
        openReviewCases,
        spoofAlertsOpen,
        multiSampleStudents,
        staffSubmissionsToday,
        buildingsCount,
      },
      ai: aiStatus.ok ? { online: true, ...aiStatus.data } : { online: false, error: aiStatus.data?.error || 'AI server offline' },
      timezone: getSetting(db, 'campus_timezone', 'Asia/Kolkata'),
      testModeEnabled: getSetting(db, 'test_mode_enabled', 'false') === 'true',
      serverTimeUtc: new Date().toISOString(),
    })
  })

  // ══════════════════════════════════════════════════════
  // CAMERAS & DIAGNOSTICS
  // ══════════════════════════════════════════════════════
  app.get('/api/cameras', auth, async (req, res) => {
    let rows = []
    try {
      rows = db.prepare(`
        SELECT c.*, b.name AS building_name, f.name AS floor_name, r.name AS room_name, r.code AS room_code
        FROM cameras c
        LEFT JOIN buildings b ON b.id = c.building_id
        LEFT JOIN floors f ON f.id = c.floor_id
        LEFT JOIN rooms r ON r.id = c.room_id
        ORDER BY CASE WHEN c.camera_uid='entry' THEN 0 WHEN c.camera_uid='exit' THEN 1 ELSE 2 END, c.id ASC
      `).all()
    } catch {
      rows = db.prepare('SELECT *, role AS camera_uid FROM camera_configs').all()
    }
    const aiResRaw = await getAiStatus()
    const edgeFresh = Date.now() - edgeState.updatedAt < 15000 && edgeState.aiData
    const aiRes = aiResRaw.ok ? aiResRaw : (edgeFresh ? { ok: true, data: { ...edgeState.aiData, mode: 'edge_push' } } : aiResRaw)
    const aiCams = (aiRes.ok && aiRes.data && aiRes.data.cameras) || {}
    const cameras = rows.map((r) => {
      const uid = r.camera_uid || r.role
      return {
        ...r,
        rtsp_url_enc: undefined,
        substream_url_enc: undefined,
        camera_uid: uid,
        zone: r.zone_json ? JSON.parse(r.zone_json) : null,
        masked_url: r.has_credentials
          ? `rtsp://****:****@${r.ip_address}:${r.port}${r.stream_path}`
          : `rtsp://${r.ip_address}:${r.port}${r.stream_path}`,
        live: aiCams[uid] || aiCams[r.role] || {
          camera_uid: uid,
          role: r.role,
          status: aiRes.ok ? 'disconnected' : 'ai_offline',
          fps: 0,
          processing_fps: 0,
          latency_ms: 0,
          resolution: '—',
          reconnect_attempts: 0,
          faces_detected: 0,
        },
      }
    })
    res.json({ cameras, aiOnline: aiRes.ok })
  })

  app.put('/api/cameras/:role', auth, adminOnly, async (req, res) => {
    const camParam = req.params.role
    const existing = db.prepare('SELECT * FROM cameras WHERE camera_uid=? OR role=?').get(camParam, camParam)
      || db.prepare('SELECT *, role AS camera_uid FROM camera_configs WHERE role=?').get(camParam)
    if (!existing) return res.status(404).json({ error: 'Camera config not found' })
    const role = existing.role
    const camUid = existing.camera_uid || existing.role
    const {
      name,
      role: bodyRole,
      rtsp_url: rtspUrl,
      ip_address: bodyIp,
      port: bodyPort,
      stream_path: bodyPath,
      substream_path: bodySubPath,
      username: bodyUser,
      password: bodyPass,
      clear_credentials: clearCreds,
      management_ip: bodyMgmtIp,
      subnet_mask: bodySubnetMask,
      gateway: bodyGateway,
      transport: bodyTransport,
      codec_preference: bodyCodec,
      connect_timeout_ms: bodyConnTimeout,
      read_timeout_ms: bodyReadTimeout,
      building_id: bodyBuildingId,
      floor_id: bodyFloorId,
      room_id: bodyRoomId,
      physical_location: bodyPhysicalLocation,
      direction: bodyDirection,
      recording_policy: bodyRecPolicy,
      attendance_eligible: bodyAttEligible,
      enabled,
      zone,
    } = req.body || {}

    const existingUrl = decryptText(existing.rtsp_url_enc) || `rtsp://${existing.ip_address}:${existing.port}${existing.stream_path}`
    const existingParsed = parseRtspUrl(existingUrl)

    let ip = existing.ip_address
    let port = existing.port
    let streamPath = existing.stream_path
    let rtspUrlEnc = existing.rtsp_url_enc
    let hasCredentials = existing.has_credentials

    if (rtspUrl && typeof rtspUrl === 'string' && rtspUrl.trim()) {
      const parsed = parseRtspUrl(rtspUrl.trim())
      if (!parsed.valid) {
        return res.status(400).json({ error: parsed.error })
      }
      ip = parsed.ip
      port = parsed.port
      streamPath = parsed.streamPath || '/stream1'
      rtspUrlEnc = encryptText(rtspUrl.trim())
      hasCredentials = parsed.hasCredentials ? 1 : 0
    } else if (
      bodyIp !== undefined ||
      bodyPort !== undefined ||
      bodyPath !== undefined ||
      bodyUser !== undefined ||
      bodyPass !== undefined ||
      clearCreds
    ) {
      ip = bodyIp !== undefined ? String(bodyIp).trim() : existing.ip_address
      if (!isValidHostOrIp(ip)) {
        return res.status(400).json({ error: 'Invalid RTSP IP address or hostname' })
      }
      port = bodyPort !== undefined ? Number(bodyPort) : Number(existing.port || 554)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(400).json({ error: 'RTSP port must be between 1 and 65535' })
      }
      streamPath = bodyPath !== undefined ? String(bodyPath).trim() : (existing.stream_path || '/stream1')
      if (!streamPath.startsWith('/')) streamPath = `/${streamPath}`

      let nextUser = existingParsed.valid && !existingParsed.hasPlaceholderCredentials ? existingParsed.username : ''
      let nextPass = existingParsed.valid && !existingParsed.hasPlaceholderCredentials ? existingParsed.password : ''
      if (clearCreds) {
        nextUser = ''
        nextPass = ''
      } else {
        if (bodyUser !== undefined && String(bodyUser).trim() !== '') nextUser = String(bodyUser).trim()
        if (bodyPass !== undefined && String(bodyPass) !== '') nextPass = String(bodyPass)
      }
      const rebuilt = buildRtspUrl({ ip, port, streamPath, username: nextUser, password: nextPass })
      const reParsed = parseRtspUrl(rebuilt)
      rtspUrlEnc = encryptText(rebuilt)
      hasCredentials = reParsed.hasCredentials ? 1 : 0
    }

    const managementIp = bodyMgmtIp !== undefined ? String(bodyMgmtIp).trim() : (existing.management_ip || '')
    if (managementIp && !isValidHostOrIp(managementIp)) {
      return res.status(400).json({ error: 'Invalid camera management IP address' })
    }
    const subnetMask = bodySubnetMask !== undefined ? String(bodySubnetMask).trim() : (existing.subnet_mask || '255.255.255.0')
    if (subnetMask && !isValidSubnetMask(subnetMask)) {
      return res.status(400).json({ error: 'Invalid subnet mask (e.g. 255.255.255.0)' })
    }
    const gateway = bodyGateway !== undefined ? String(bodyGateway).trim() : (existing.gateway || '')
    if (gateway && !isValidIpv4(gateway)) {
      return res.status(400).json({ error: 'Invalid gateway IPv4 address' })
    }
    const transport = bodyTransport !== undefined ? String(bodyTransport).toLowerCase() : (existing.transport || 'tcp')
    if (!['tcp', 'udp'].includes(transport)) {
      return res.status(400).json({ error: 'Transport must be tcp or udp' })
    }
    const codecPref = bodyCodec !== undefined ? String(bodyCodec).toLowerCase() : (existing.codec_preference || 'auto')
    if (!['auto', 'h264', 'h265'].includes(codecPref)) {
      return res.status(400).json({ error: 'Codec preference must be auto, h264, or h265' })
    }
    const connectTimeoutMs = bodyConnTimeout !== undefined ? Number(bodyConnTimeout) : Number(existing.connect_timeout_ms || 8000)
    const readTimeoutMs = bodyReadTimeout !== undefined ? Number(bodyReadTimeout) : Number(existing.read_timeout_ms || 5000)
    if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs < 1000 || connectTimeoutMs > 30000) {
      return res.status(400).json({ error: 'Connection timeout must be between 1000 and 30000 ms' })
    }
    if (!Number.isFinite(readTimeoutMs) || readTimeoutMs < 1000 || readTimeoutMs > 30000) {
      return res.status(400).json({ error: 'Read timeout must be between 1000 and 30000 ms' })
    }

    const now = new Date().toISOString()
    const zoneJson = zone !== undefined ? (zone ? JSON.stringify(zone) : null) : existing.zone_json
    const nextRole = ['entry', 'exit'].includes(camUid) ? camUid : (bodyRole || role)
    const nextSubPath = bodySubPath !== undefined ? bodySubPath : (existing.substream_path || '/stream2')

    if (['entry', 'exit'].includes(camUid)) {
      db.prepare(`
        UPDATE camera_configs
        SET name=?, ip_address=?, port=?, stream_path=?, rtsp_url_enc=?, has_credentials=?, enabled=?, zone_json=?,
            management_ip=?, subnet_mask=?, gateway=?, transport=?, codec_preference=?, connect_timeout_ms=?, read_timeout_ms=?,
            updated_at=?, updated_by=?
        WHERE role=?
      `).run(
        name || existing.name, ip, port, streamPath, rtspUrlEnc, hasCredentials,
        enabled === undefined ? existing.enabled : enabled ? 1 : 0, zoneJson,
        managementIp || null, subnetMask, gateway || null, transport, codecPref,
        Math.round(connectTimeoutMs), Math.round(readTimeoutMs), now, userName(req.user.id), camUid
      )
    }

    db.prepare(`
      UPDATE cameras
      SET name=?, role=?, ip_address=?, port=?, stream_path=?, substream_path=?, rtsp_url_enc=?, has_credentials=?,
          enabled=?, management_ip=?, subnet_mask=?, gateway=?, transport=?, codec_preference=?,
          connect_timeout_ms=?, read_timeout_ms=?, building_id=COALESCE(?, building_id),
          floor_id=COALESCE(?, floor_id), room_id=COALESCE(?, room_id),
          physical_location=COALESCE(?, physical_location), direction=COALESCE(?, direction),
          recording_policy=COALESCE(?, recording_policy), attendance_eligible=COALESCE(?, attendance_eligible),
          updated_at=?, updated_by=?
      WHERE camera_uid=?
    `).run(
      name || existing.name, nextRole, ip, port, streamPath, nextSubPath, rtspUrlEnc, hasCredentials,
      enabled === undefined ? existing.enabled : enabled ? 1 : 0,
      managementIp || null, subnetMask, gateway || null, transport, codecPref,
      Math.round(connectTimeoutMs), Math.round(readTimeoutMs),
      bodyBuildingId ?? null, bodyFloorId ?? null, bodyRoomId ?? null,
      bodyPhysicalLocation ?? null, bodyDirection ?? null, bodyRecPolicy ?? null,
      bodyAttEligible === undefined ? null : (bodyAttEligible ? 1 : 0),
      now, userName(req.user.id), camUid
    )

    const updated = db.prepare('SELECT * FROM cameras WHERE camera_uid=?').get(camUid)
      || db.prepare('SELECT *, role AS camera_uid FROM camera_configs WHERE role=?').get(camUid)
    await pushCameraConfigToAi(updated)
    addAudit(userName(req.user.id), `Updated ${camUid.toUpperCase()} camera configuration (${ip}:${port})`)
    addSystemLog(db, 'info', 'camera', `Updated ${camUid} camera config for ${ip}:${port}`)
    broadcast('camera_update', { role: camUid, cameraUid: camUid })

    res.json({
      ok: true,
      camera: {
        camera_uid: updated.camera_uid || updated.role,
        role: updated.role,
        name: updated.name,
        ip_address: updated.ip_address,
        port: updated.port,
        stream_path: updated.stream_path,
        substream_path: updated.substream_path || '/stream2',
        has_credentials: updated.has_credentials,
        enabled: updated.enabled,
        management_ip: updated.management_ip,
        subnet_mask: updated.subnet_mask,
        gateway: updated.gateway,
        transport: updated.transport,
        codec_preference: updated.codec_preference,
        connect_timeout_ms: updated.connect_timeout_ms,
        read_timeout_ms: updated.read_timeout_ms,
        masked_url: updated.has_credentials
          ? `rtsp://****:****@${updated.ip_address}:${updated.port}${updated.stream_path}`
          : `rtsp://${updated.ip_address}:${updated.port}${updated.stream_path}`,
      },
    })
  })

  app.post('/api/cameras/:role/start', auth, operatorOrAdmin, async (req, res) => {
    const camId = req.params.role
    const camRow = db.prepare('SELECT * FROM cameras WHERE camera_uid=? OR role=?').get(camId, camId)
      || db.prepare('SELECT *, role AS camera_uid FROM camera_configs WHERE role=?').get(camId)
    if (!camRow) return res.status(404).json({ error: 'Camera config not found' })
    const uid = camRow.camera_uid || camRow.role

    await pushSettingsToAi(db, INTERNAL_SECRET)
    await pushTemplatesToAi(db)
    await pushCameraConfigToAi(camRow)

    const r = await aiFetch(`/camera/${encodeURIComponent(uid)}/start`, {
      method: 'POST',
      body: JSON.stringify(req.body || {}),
    })
    addAudit(userName(req.user.id), `Started ${uid.toUpperCase()} camera stream`)
    broadcast('camera_update', { role: uid, cameraUid: uid })
    res.status(r.ok ? 200 : 400).json({
      ok: Boolean(r.data?.ok),
      error: maskSecretsInText(r.data?.error || ''),
      camera: r.data?.camera || null,
    })
  })

  app.post('/api/cameras/:role/stop', auth, operatorOrAdmin, async (req, res) => {
    const camId = req.params.role
    const camRow = db.prepare('SELECT camera_uid, role FROM cameras WHERE camera_uid=? OR role=?').get(camId, camId)
    const uid = camRow?.camera_uid || camId
    const r = await aiFetch(`/camera/${encodeURIComponent(uid)}/stop`, { method: 'POST' })
    addAudit(userName(req.user.id), `Stopped ${uid.toUpperCase()} camera stream`)
    broadcast('camera_update', { role: uid, cameraUid: uid })
    res.json(r.data || { ok: false })
  })

  app.post('/api/cameras/:role/diagnostics', auth, operatorOrAdmin, async (req, res) => {
    const camId = req.params.role
    const camRow = db.prepare('SELECT * FROM cameras WHERE camera_uid=? OR role=?').get(camId, camId)
      || db.prepare('SELECT *, role AS camera_uid FROM camera_configs WHERE role=?').get(camId)
    if (!camRow) return res.status(404).json({ error: 'Camera config not found' })
    const uid = camRow.camera_uid || camRow.role

    await pushSettingsToAi(db, INTERNAL_SECRET)
    await pushCameraConfigToAi(camRow)
    const scope = ['all', 'network', 'rtsp', 'decoder'].includes(req.body?.scope) ? req.body.scope : 'all'
    const r = await aiFetch(`/camera/${encodeURIComponent(uid)}/diagnostics`, {
      method: 'POST',
      body: JSON.stringify({ scope }),
      timeoutMs: 14000,
    })
    if (!r.ok) {
      return res.status(503).json({
        ok: false,
        role: uid,
        overall_status: 'ai_offline',
        diagnosis_code: 'ai_server_offline',
        recommendations: ['Start the Python AI server before running RTSP diagnostics.'],
      })
    }

    const report = r.data
    try {
      db.prepare('INSERT INTO camera_health_logs(camera_role, status, fps, latency_ms, error_message, recorded_at) VALUES(?,?,?,?,?,?)')
        .run(
          uid,
          report.overall_status || 'unknown',
          0,
          report.tcp_check?.latency_ms || 0,
          maskSecretsInText(report.tcp_check?.detail || report.rtsp_check?.detail || ''),
          new Date().toISOString()
        )
    } catch {
      // Non-fatal
    }
    res.json(report)
  })

  app.get('/api/cameras/:role/enhance-preview', auth, operatorOrAdmin, async (req, res) => {
    const camId = req.params.role
    const r = await aiFetch(`/camera/${encodeURIComponent(camId)}/enhance-preview`, { method: 'GET' })
    res.status(r.status || 200).json(r.data)
  })

  app.get('/api/cameras/:role/stream', streamAuth, (req, res) => {
    const camId = req.params.role
    const width = Number(req.query.width || 720)
    const target = new URL(`${AI_BASE_URL()}/camera/${encodeURIComponent(camId)}/stream?width=${width}`)
    const transportMod = target.protocol === 'https:' ? https : http
    let edgeInterval = null

    const fallbackToEdgeMjpeg = () => {
      const snap = edgeState.snapshots.get(camId)
      if (!snap || Date.now() - snap.updatedAt > 15000) {
        if (!res.headersSent) res.status(503).json({ error: 'AI stream server offline' })
        return
      }
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Connection: 'keep-alive',
      })
      const sendFrame = () => {
        const cur = edgeState.snapshots.get(camId)
        if (!cur || Date.now() - cur.updatedAt > 20000) return
        res.write(`--frame\r\nContent-Type: image/jpeg\r\n\r\n`)
        res.write(cur.jpg)
        res.write('\r\n')
      }
      sendFrame()
      edgeInterval = setInterval(sendFrame, 1000)
    }

    const proxyReq = transportMod.get(target, (proxyRes) => {
      if (proxyRes.statusCode !== 200) {
        proxyRes.resume()
        fallbackToEdgeMjpeg()
        return
      }
      res.writeHead(200, {
        'Content-Type': proxyRes.headers['content-type'] || 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Connection: 'keep-alive',
      })
      proxyRes.pipe(res)
    })
    proxyReq.on('error', () => {
      fallbackToEdgeMjpeg()
    })
    req.on('close', () => {
      if (edgeInterval) clearInterval(edgeInterval)
      proxyReq.destroy()
    })
  })

  // ══════════════════════════════════════════════════════
  // STUDENTS & BIOMETRIC ENROLLMENT
  // ══════════════════════════════════════════════════════
  app.get('/api/students', auth, (req, res) => {
    const rows = db.prepare(`
      SELECT s.*,
        (SELECT COUNT(*) FROM biometric_templates bt WHERE bt.student_roll = s.roll) AS enrolled_samples
      FROM students s
      ORDER BY s.roll
    `).all()
    res.json(rows)
  })

  app.post('/api/students', auth, adminOnly, (req, res) => {
    const { roll, student_id: studentId, reg_no: regNo, name, cls, dept, year, consent_status: consentStatus } = req.body || {}
    if (!roll || !name) return res.status(400).json({ error: 'Roll number and full name are required' })
    const now = new Date().toISOString()
    try {
      db.prepare(`
        INSERT INTO students(roll, student_id, reg_no, name, class, dept, year, active, enrollment_date, consent_status, consent_updated_at, updated_at)
        VALUES(?,?,?,?,?,?,?,1,?,?,?,?)
      `).run(
        Number(roll),
        studentId || `SRM-${String(roll).padStart(3, '0')}`,
        regNo || '',
        String(name).trim(),
        cls || 'CSE-A',
        dept || 'CSE',
        year || 'Second Year',
        now.slice(0, 10),
        consentStatus || 'granted',
        now,
        now
      )
      addAudit(userName(req.user.id), `Registered student Roll ${roll} (${name})`)
      res.json({ ok: true })
    } catch {
      res.status(409).json({ error: `Student with Roll ${roll} already exists` })
    }
  })

  app.put('/api/students/:roll', auth, adminOnly, (req, res) => {
    const { name, student_id: studentId, reg_no: regNo, cls, dept, year, active, consent_status: consentStatus } = req.body || {}
    const now = new Date().toISOString()
    db.prepare(`
      UPDATE students
      SET name=?, student_id=?, reg_no=?, class=?, dept=?, year=?, active=COALESCE(?, active),
          consent_status=COALESCE(?, consent_status), updated_at=?
      WHERE roll=?
    `).run(name, studentId, regNo, cls, dept || 'CSE', year || 'Second Year', active, consentStatus, now, req.params.roll)
    addAudit(userName(req.user.id), `Updated student profile Roll ${req.params.roll}`)
    res.json({ ok: true })
  })

  app.delete('/api/students/:roll', auth, adminOnly, async (req, res) => {
    const roll = Number(req.params.roll)
    const old = db.prepare('SELECT photo, name FROM students WHERE roll=?').get(roll)
    db.transaction(() => {
      db.prepare('DELETE FROM biometric_templates WHERE student_roll=?').run(roll)
      db.prepare('DELETE FROM students WHERE roll=?').run(roll)
    })()
    if (old && old.photo) {
      try { fs.unlinkSync(path.join(photosDir, old.photo)) } catch {}
    }
    await pushTemplatesToAi(db)
    addAudit(userName(req.user.id), `Deleted student Roll ${roll} and purged biometric templates`)
    res.json({ ok: true })
  })

  app.patch('/api/students/:roll/deactivate', auth, adminOnly, async (req, res) => {
    const roll = Number(req.params.roll)
    const cur = db.prepare('SELECT active FROM students WHERE roll=?').get(roll)
    const nextActive = cur && cur.active === 0 ? 1 : 0
    db.prepare('UPDATE students SET active=?, updated_at=? WHERE roll=?').run(nextActive, new Date().toISOString(), roll)
    await pushTemplatesToAi(db)
    addAudit(userName(req.user.id), `${nextActive ? 'Activated' : 'Deactivated'} student Roll ${roll}`)
    res.json({ ok: true, active: nextActive })
  })

  app.patch('/api/students/:roll/consent', auth, adminOnly, async (req, res) => {
    const roll = Number(req.params.roll)
    const { consent_status: status } = req.body || {}
    if (!['granted', 'pending', 'revoked'].includes(status)) {
      return res.status(400).json({ error: 'Invalid consent status' })
    }
    const now = new Date().toISOString()
    db.transaction(() => {
      db.prepare('UPDATE students SET consent_status=?, consent_updated_at=?, updated_at=? WHERE roll=?')
        .run(status, now, now, roll)
      if (status === 'revoked') {
        db.prepare('DELETE FROM biometric_templates WHERE student_roll=?').run(roll)
        db.prepare('UPDATE students SET biometric_count=0 WHERE roll=?').run(roll)
      }
    })()
    await pushTemplatesToAi(db)
    addAudit(userName(req.user.id), `Updated biometric consent for Roll ${roll} to ${status}`)
    res.json({ ok: true })
  })

  app.post('/api/students/:roll/photo', auth, adminOnly, (req, res) => {
    photoUpload.single('photo')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message })
      if (!req.file) return res.status(400).json({ error: 'Photo file required' })
      const roll = Number(req.params.roll)
      const old = db.prepare('SELECT photo FROM students WHERE roll=?').get(roll)
      if (old && old.photo) {
        try { fs.unlinkSync(path.join(photosDir, old.photo)) } catch {}
      }
      db.prepare('UPDATE students SET photo=?, updated_at=? WHERE roll=?')
        .run(req.file.filename, new Date().toISOString(), roll)
      await pushTemplatesToAi(db)
      addAudit(userName(req.user.id), `Updated profile photo for Roll ${roll}`)
      res.json({ ok: true, photo: req.file.filename })
    })
  })

  app.get('/api/students/:roll/biometrics', auth, adminOnly, (req, res) => {
    const roll = Number(req.params.roll)
    // Never return embedding_enc or raw embedding vector
    const rows = db.prepare(`
      SELECT id, student_roll, sample_label, quality_score, blur_score, luma_score, face_size, created_at, created_by
      FROM biometric_templates
      WHERE student_roll=?
      ORDER BY id DESC
    `).all(roll)
    res.json({ templates: rows })
  })

  app.post('/api/students/:roll/enroll', auth, adminOnly, (req, res) => {
    photoUpload.single('photo')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message })
      const roll = Number(req.params.roll)
      const student = db.prepare('SELECT * FROM students WHERE roll=?').get(roll)
      if (!student) return res.status(404).json({ error: 'Student not found' })
      if (student.consent_status === 'revoked') {
        if (req.file) try { fs.unlinkSync(req.file.path) } catch {}
        return res.status(403).json({ error: 'Biometric consent is revoked for this student' })
      }

      let b64 = req.body?.image
      const sampleLabel = req.body?.sample_label || `sample_${Date.now()}`
      if (req.file) {
        b64 = fs.readFileSync(req.file.path).toString('base64')
        // Do not retain redundant raw face images unless explicitly set as profile photo
        if (req.body?.save_as_profile === 'true') {
          if (student.photo) {
            try { fs.unlinkSync(path.join(photosDir, student.photo)) } catch {}
          }
          db.prepare('UPDATE students SET photo=? WHERE roll=?').run(req.file.filename, roll)
        } else {
          try { fs.unlinkSync(req.file.path) } catch {}
        }
      }

      if (!b64) return res.status(400).json({ error: 'Enrollment photo or base64 image required' })

      const aiRes = await aiFetch('/internal/extract-embedding', {
        method: 'POST',
        body: JSON.stringify({ image: b64, exclude_roll: roll }),
        timeoutMs: 10000,
      })

      if (!aiRes.ok || !aiRes.data?.ok) {
        return res.status(aiRes.status === 503 ? 503 : 422).json({
          error: aiRes.data?.error || 'AI server failed quality check during enrollment',
          quality: aiRes.data?.quality || null,
        })
      }

      const d = aiRes.data
      if (d.duplicate_warning && req.body?.confirm_duplicate !== 'true') {
        return res.status(409).json({
          error: d.duplicate_warning.message,
          duplicate_warning: d.duplicate_warning,
          requires_confirmation: true,
        })
      }

      const now = new Date().toISOString()
      const ins = db.prepare(`
        INSERT INTO biometric_templates(
          student_roll, sample_label, embedding_enc, quality_score,
          blur_score, luma_score, face_size, created_at, created_by
        ) VALUES(?,?,?,?,?,?,?,?,?)
      `).run(
        roll,
        sampleLabel,
        encryptJson(d.embedding),
        d.quality_score || 0,
        d.blur_score || 0,
        d.luma_score || 0,
        d.face_size || 0,
        now,
        userName(req.user.id)
      )

      db.prepare('UPDATE students SET biometric_count = (SELECT COUNT(*) FROM biometric_templates WHERE student_roll=?), updated_at=? WHERE roll=?')
        .run(roll, now, roll)

      await pushTemplatesToAi(db)
      addAudit(userName(req.user.id), `Enrolled biometric sample (${sampleLabel}) for Roll ${roll}`)
      res.json({
        ok: true,
        templateId: ins.lastInsertRowid,
        quality_score: d.quality_score,
        blur_score: d.blur_score,
        lighting_status: d.lighting_status,
        duplicate_warning: d.duplicate_warning || null,
      })
    })
  })

  app.delete('/api/students/:roll/biometrics/:templateId', auth, adminOnly, async (req, res) => {
    const roll = Number(req.params.roll)
    db.prepare('DELETE FROM biometric_templates WHERE id=? AND student_roll=?').run(req.params.templateId, roll)
    db.prepare('UPDATE students SET biometric_count = (SELECT COUNT(*) FROM biometric_templates WHERE student_roll=?) WHERE roll=?')
      .run(roll, roll)
    await pushTemplatesToAi(db)
    addAudit(userName(req.user.id), `Deleted biometric sample #${req.params.templateId} for Roll ${roll}`)
    res.json({ ok: true })
  })

  app.post('/api/students/import', auth, adminOnly, (req, res) => {
    const { rows } = req.body || {}
    if (!Array.isArray(rows)) return res.status(400).json({ error: 'rows array required' })
    const ins = db.prepare(`
      INSERT OR IGNORE INTO students(roll,student_id,reg_no,name,class,dept,year,active,enrollment_date)
      VALUES(?,?,?,?,?,?,?,1,?)
    `)
    const today = new Date().toISOString().slice(0, 10)
    let added = 0, skipped = 0
    db.transaction(() => {
      for (const r of rows) {
        if (!r.roll || !r.name) { skipped++; continue }
        const info = ins.run(Number(r.roll), r.student_id || '', r.reg_no || '', r.name, r.class || 'CSE-A', r.dept || 'CSE', r.year || 'Second Year', today)
        if (info.changes > 0) added++
        else skipped++
      }
    })()
    addAudit(userName(req.user.id), `CSV import: ${added} added, ${skipped} skipped`)
    res.json({ ok: true, added, skipped })
  })

  app.post('/api/ai/sync-students', auth, operatorOrAdmin, async (req, res) => {
    await pushSettingsToAi(db, INTERNAL_SECRET)
    const r = await pushTemplatesToAi(db)
    res.status(r.ok ? 200 : 503).json({
      ok: r.ok,
      count: r.data?.loaded_students || 0,
      templates: r.data?.loaded_templates || 0,
      error: r.data?.error || null,
    })
  })

  // ══════════════════════════════════════════════════════
  // SUBJECTS
  // ══════════════════════════════════════════════════════
  app.get('/api/subjects', auth, (req, res) => {
    let all = db.prepare('SELECT * FROM subjects ORDER BY id').all()
    if (req.user.role === 'faculty') {
      const me = userName(req.user.id)
      const mine = all.filter((s) => s.faculty === me)
      if (mine.length > 0) all = mine
    }
    res.json(all)
  })

  app.post('/api/subjects', auth, adminOnly, (req, res) => {
    const { name, faculty, cls } = req.body || {}
    if (!name || !faculty) return res.status(400).json({ error: 'Subject name and faculty required' })
    db.prepare('INSERT INTO subjects(name,faculty,class) VALUES(?,?,?)').run(name, faculty, cls || 'CSE-A')
    res.json({ ok: true })
  })

  app.put('/api/subjects/:id', auth, adminOnly, (req, res) => {
    const { name, faculty, cls } = req.body || {}
    db.prepare('UPDATE subjects SET name=?,faculty=?,class=? WHERE id=?').run(name, faculty, cls, req.params.id)
    res.json({ ok: true })
  })

  app.delete('/api/subjects/:id', auth, adminOnly, (req, res) => {
    db.prepare('DELETE FROM subjects WHERE id=?').run(req.params.id)
    res.json({ ok: true })
  })

  // ══════════════════════════════════════════════════════
  // SESSIONS
  // ══════════════════════════════════════════════════════
  app.get('/api/sessions', auth, (req, res) => {
    const rows = db.prepare(`
      SELECT s.*, sb.name AS subject, sb.faculty, r.code AS room_code, r.name AS room_name,
        (SELECT COUNT(*) FROM attendance_events ae WHERE ae.session_id=s.id AND ae.camera_role='entry') AS entry_count,
        (SELECT COUNT(*) FROM attendance_events ae WHERE ae.session_id=s.id AND ae.camera_role='exit') AS exit_count,
        (SELECT COUNT(*) FROM unknown_detections ud WHERE ud.session_id=s.id AND ud.review_status!='dismissed') AS unknown_count,
        (SELECT COUNT(*) FROM occupancy_state os WHERE os.session_id=s.id AND os.state='inside') AS currently_inside
      FROM sessions s
      LEFT JOIN subjects sb ON sb.id = s.subject_id
      LEFT JOIN rooms r ON r.id = s.room_id
      ORDER BY s.id DESC
    `).all()
    res.json(rows)
  })

  app.get('/api/sessions/active', auth, (req, res) => {
    const activeList = db.prepare(`
      SELECT s.*, sb.name AS subject, sb.faculty, r.code AS room_code, r.name AS room_name
      FROM sessions s
      LEFT JOIN subjects sb ON sb.id = s.subject_id
      LEFT JOIN rooms r ON r.id = s.room_id
      WHERE s.status='active'
      ORDER BY s.id DESC
    `).all()
    res.json({ session: activeList[0] || null, sessions: activeList })
  })

  app.post('/api/sessions', auth, operatorOrAdmin, (req, res) => {
    const {
      subject_id: subjectId,
      period,
      date,
      session_name: sessionName,
      start_time: startTime,
      end_time: endTime,
      class: clsOverride,
      room_id: bodyRoomId,
      building_id: bodyBuildingId,
      is_test_session: isTestSession,
      notes,
    } = req.body || {}
    const sb = db.prepare('SELECT * FROM subjects WHERE id=?').get(subjectId)
    if (!sb || !period || !date) {
      return res.status(400).json({ error: 'Subject, period, and date are required' })
    }
    const effectiveClass = clsOverride || sb.class
    let roomId = bodyRoomId ? Number(bodyRoomId) : null
    if (!roomId) {
      roomId = effectiveClass === 'CSE-B' ? 2 : 1
    }
    const roomRow = db.prepare('SELECT id, building_id FROM rooms WHERE id=?').get(roomId)
    const finalRoomId = roomRow ? roomRow.id : null
    const finalBuildingId = bodyBuildingId ? Number(bodyBuildingId) : (roomRow ? roomRow.building_id : 1)
    const me = userName(req.user.id)
    try {
      const info = db.prepare(`
        INSERT INTO sessions(
          class, subject_id, period, date, status, created_by,
          session_name, start_time, end_time, operator_name, is_test_session, room_id, building_id, notes
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        effectiveClass,
        sb.id,
        Number(period),
        date,
        'scheduled',
        me,
        sessionName || `${sb.name} (${effectiveClass}) - Period ${period}`,
        startTime || null,
        endTime || null,
        me,
        isTestSession ? 1 : 0,
        finalRoomId,
        finalBuildingId,
        notes || null
      )
      const created = db.prepare(`
        SELECT s.*, sb.name AS subject, sb.faculty, r.code AS room_code, r.name AS room_name
        FROM sessions s
        LEFT JOIN subjects sb ON sb.id = s.subject_id
        LEFT JOIN rooms r ON r.id = s.room_id
        WHERE s.id=?
      `).get(info.lastInsertRowid)
      addAudit(me, `Created session #${info.lastInsertRowid}: ${created.session_name}`)
      res.json({ ok: true, id: info.lastInsertRowid, session: created })
    } catch {
      res.status(409).json({ error: 'A session for this class, subject, period, and date already exists' })
    }
  })

  app.post('/api/sessions/:id/start', auth, operatorOrAdmin, (req, res) => {
    const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id)
    if (!sess) return res.status(404).json({ error: 'Session not found' })
    if (sess.status === 'final') return res.status(409).json({ error: 'Finalized sessions cannot be restarted' })

    const now = new Date().toISOString()
    const me = userName(req.user.id)
    db.transaction(() => {
      // Stop ONLY conflicting active session in the same classroom room (or same class if roomless) so 2 classrooms run in parallel
      if (sess.room_id) {
        db.prepare("UPDATE sessions SET status='stopped', ended_at=COALESCE(ended_at, ?) WHERE status='active' AND COALESCE(is_test_session,0)=? AND room_id=? AND id!=?")
          .run(now, sess.is_test_session ? 1 : 0, sess.room_id, sess.id)
      } else {
        db.prepare("UPDATE sessions SET status='stopped', ended_at=COALESCE(ended_at, ?) WHERE status='active' AND COALESCE(is_test_session,0)=? AND room_id IS NULL AND class=? AND id!=?")
          .run(now, sess.is_test_session ? 1 : 0, sess.class, sess.id)
      }
      db.prepare("UPDATE sessions SET status='active', active_started_at=COALESCE(active_started_at, ?), operator_name=? WHERE id=?")
        .run(now, me, sess.id)
    })()

    addAudit(me, `Started live attendance session #${sess.id} (${sess.class}${sess.room_id ? ` room #${sess.room_id}` : ''})`)
    broadcast('session_update', { sessionId: sess.id, status: 'active' })
    res.json({ ok: true, status: 'active' })
  })

  app.post('/api/sessions/:id/pause', auth, operatorOrAdmin, (req, res) => {
    const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id)
    if (!sess) return res.status(404).json({ error: 'Session not found' })
    db.prepare("UPDATE sessions SET status='paused' WHERE id=?").run(sess.id)
    addAudit(userName(req.user.id), `Paused session #${sess.id}`)
    broadcast('session_update', { sessionId: sess.id, status: 'paused' })
    res.json({ ok: true, status: 'paused' })
  })

  app.post('/api/sessions/:id/resume', auth, operatorOrAdmin, (req, res) => {
    const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id)
    if (!sess) return res.status(404).json({ error: 'Session not found' })
    if (sess.status === 'final') return res.status(409).json({ error: 'Finalized session cannot resume' })
    const now = new Date().toISOString()
    db.transaction(() => {
      if (sess.room_id) {
        db.prepare("UPDATE sessions SET status='stopped', ended_at=COALESCE(ended_at, ?) WHERE status='active' AND COALESCE(is_test_session,0)=? AND room_id=? AND id!=?")
          .run(now, sess.is_test_session ? 1 : 0, sess.room_id, sess.id)
      } else {
        db.prepare("UPDATE sessions SET status='stopped', ended_at=COALESCE(ended_at, ?) WHERE status='active' AND COALESCE(is_test_session,0)=? AND room_id IS NULL AND class=? AND id!=?")
          .run(now, sess.is_test_session ? 1 : 0, sess.class, sess.id)
      }
      db.prepare("UPDATE sessions SET status='active' WHERE id=?").run(sess.id)
    })()
    addAudit(userName(req.user.id), `Resumed session #${sess.id}`)
    broadcast('session_update', { sessionId: sess.id, status: 'active' })
    res.json({ ok: true, status: 'active' })
  })

  app.post('/api/sessions/:id/stop', auth, operatorOrAdmin, (req, res) => {
    const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id)
    if (!sess) return res.status(404).json({ error: 'Session not found' })
    const now = new Date().toISOString()
    db.prepare("UPDATE sessions SET status='stopped', ended_at=? WHERE id=?").run(now, sess.id)
    addAudit(userName(req.user.id), `Stopped session #${sess.id}`)
    broadcast('session_update', { sessionId: sess.id, status: 'stopped' })
    res.json({ ok: true, status: 'stopped' })
  })

  // Legacy-compatible session endpoints (real DB data only, no fake demoCandidates)
  app.post('/api/sessions/:id/live-detect', auth, operatorOrAdmin, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    const { roll, name, reg_no: regNo, confidence, is_unknown: isUnknown, event_type: eventType } = req.body || {}
    const role = eventType === 'exit' ? 'exit' : 'entry'
    const result = processIncomingEvent(db, {
      session_id: sess.id,
      camera_role: role,
      event_type: role,
      is_unknown: Boolean(isUnknown),
      roll,
      name,
      reg_no: regNo,
      confidence,
      is_test: Boolean(sess.is_test_session),
    })
    if (!result.ok) return res.status(result.status || 400).json(result)
    const sum = result.summary || getSessionOccupancySummary(db, sess.id)
    res.json({ ok: true, present: sum.attendedStudents, unknown: sum.unknownUniqueTracks })
  })

  app.get('/api/sessions/:id/live-events', auth, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    const events = db.prepare('SELECT * FROM attendance_events WHERE session_id=? ORDER BY id DESC LIMIT 100').all(sess.id)
    const sum = getSessionOccupancySummary(db, sess.id)
    res.json({
      events,
      present: sum.attendedStudents,
      inside: sum.registeredInside,
      unknown: sum.unknownUniqueTracks,
      exited: sum.exitedCount,
      summary: sum,
    })
  })

  app.post('/api/sessions/:id/cctv', auth, operatorOrAdmin, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    upload.single('video')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message })
      if (!req.file) return res.status(400).json({ error: 'Video file required' })
      db.prepare('INSERT INTO evidence(session_id,source,stored_name,original_name,created_at) VALUES(?,?,?,?,?)')
        .run(sess.id, 'cctv', req.file.filename, req.file.originalname, new Date().toISOString())
      addAudit(userName(req.user.id), `Uploaded CCTV evidence for session #${sess.id}`)
      res.json({ ok: true, message: 'Video evidence stored. Run live AI pipeline or test mode to extract verified candidates.' })
    })
  })

  app.get('/api/sessions/:id/candidates', auth, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    const rows = db.prepare(`
      SELECT st.roll, st.name, st.reg_no, st.photo,
        COALESCE(c.result, CASE WHEN os.entry_count > 0 THEN 'Identified' ELSE 'Not detected' END) AS result,
        COALESCE(c.confidence, ROUND(os.last_confidence, 0), 0) AS confidence,
        COALESCE(c.ts, os.first_entry_at, '—') AS ts
      FROM students st
      LEFT JOIN candidates c ON c.session_id=? AND c.source='cctv' AND c.roll=st.roll
      LEFT JOIN occupancy_state os ON os.session_id=? AND os.student_roll=st.roll
      WHERE st.class=? AND st.active=1
      ORDER BY st.roll
    `).all(sess.id, sess.id, sess.class)
    res.json({ session: sess, rows })
  })

  app.post('/api/sessions/:id/staff', auth, operatorOrAdmin, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    upload.single('video')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message })
      if (req.file) {
        db.prepare('INSERT INTO evidence(session_id,source,stored_name,original_name,created_at) VALUES(?,?,?,?,?)')
          .run(sess.id, 'staff', req.file.filename, req.file.originalname, new Date().toISOString())
      }
      res.json({ ok: true })
    })
  })

  app.get('/api/sessions/:id/compare', auth, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    const occ = Object.fromEntries(
      db.prepare('SELECT * FROM occupancy_state WHERE session_id=?').all(sess.id).map((r) => [r.student_roll, r])
    )
    const d = Object.fromEntries(
      db.prepare('SELECT * FROM decisions WHERE session_id=?').all(sess.id).map((r) => [r.roll, r])
    )
    const rows = db.prepare('SELECT roll,name,reg_no,photo FROM students WHERE class=? AND active=1 ORDER BY roll').all(sess.class)
      .map((st) => {
        const o = occ[st.roll]
        return {
          ...st,
          cctv: o && o.entry_count > 0 ? { result: 'Identified', confidence: Math.round(o.last_confidence || 0), ts: o.first_entry_at } : null,
          staff: o && o.exit_count > 0 ? { result: 'Exited', confidence: Math.round(o.last_confidence || 0), ts: o.last_exit_at } : null,
          occupancy: o || null,
          decision: d[st.roll] || null,
        }
      })
    res.json({ rows, hasCctv: Object.keys(occ).length > 0, hasStaff: true })
  })

  app.post('/api/sessions/:id/decision', auth, operatorOrAdmin, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    const { roll, decision, reason } = req.body || {}
    if (!['P', 'A'].includes(decision) || !reason || reason.trim().length < 3) {
      return res.status(400).json({ error: 'Decision (P/A) and reason (min 3 chars) required' })
    }
    const me = userName(req.user.id)
    const now = new Date().toISOString()
    db.prepare('INSERT OR REPLACE INTO decisions VALUES(?,?,?,?,?,?)')
      .run(sess.id, roll, decision, reason.trim(), me, now)
    addAudit(me, `Session ${sess.id}: Roll ${roll} marked ${decision} (${reason.trim()})`)
    res.json({ ok: true })
  })

  app.post('/api/sessions/:id/approve', auth, operatorOrAdmin, (req, res) => {
    const sess = canAccessSession(req, req.params.id)
    if (!sess) return res.status(403).json({ error: 'Access denied' })
    if (sess.status === 'final') return res.status(409).json({ error: 'Session already finalized' })
    const occ = Object.fromEntries(
      db.prepare('SELECT * FROM occupancy_state WHERE session_id=?').all(sess.id).map((r) => [r.student_roll, r])
    )
    const d = Object.fromEntries(
      db.prepare('SELECT roll,decision FROM decisions WHERE session_id=?').all(sess.id).map((r) => [r.roll, r.decision])
    )
    const rows = db.prepare('SELECT roll FROM students WHERE class=? AND active=1').all(sess.class).map((st) => {
      const o = occ[st.roll]
      const autoPresent = o && o.entry_count > 0 && !o.needs_review
      return {
        roll: st.roll,
        status: d[st.roll] || (autoPresent ? 'P' : '?'),
      }
    })
    const ins = db.prepare('INSERT OR REPLACE INTO records VALUES(?,?,?)')
    const me = userName(req.user.id)
    const now = new Date().toISOString()
    db.transaction(() => {
      rows.forEach((r) => ins.run(sess.id, r.roll, r.status))
      db.prepare("UPDATE sessions SET status='final', approved_by=?, approved_at=?, ended_at=COALESCE(ended_at, ?) WHERE id=?")
        .run(me, now, now, sess.id)
    })()
    const pending = rows.filter((r) => r.status === '?').length
    addAudit(me, `Finalized session #${sess.id} (${pending} pending manual review)`)
    broadcast('session_update', { sessionId: sess.id, status: 'final' })
    res.json({ ok: true, pending })
  })

  // ══════════════════════════════════════════════════════
  // ATTENDANCE LEDGER & OCCUPANCY
  // ══════════════════════════════════════════════════════
  app.get('/api/attendance', auth, (req, res) => {
    const {
      session_id: sessionIdParam,
      date,
      dept,
      status: statusFilter,
      q = '',
      include_test: includeTest,
      page = '1',
      limit = '25',
      sort_by: sortBy = 'roll',
      sort_dir: sortDir = 'asc',
    } = req.query

    let session = null
    if (sessionIdParam) {
      session = db.prepare('SELECT s.*, sb.name AS subject FROM sessions s LEFT JOIN subjects sb ON sb.id=s.subject_id WHERE s.id=?')
        .get(Number(sessionIdParam))
    } else if (date) {
      session = db.prepare(`
        SELECT s.*, sb.name AS subject FROM sessions s LEFT JOIN subjects sb ON sb.id=s.subject_id
        WHERE s.date=? ${includeTest === 'true' ? '' : 'AND COALESCE(s.is_test_session,0)=0'}
        ORDER BY s.id DESC LIMIT 1
      `).get(date)
    } else {
      session = db.prepare(`
        SELECT s.*, sb.name AS subject FROM sessions s LEFT JOIN subjects sb ON sb.id=s.subject_id
        ${includeTest === 'true' ? '' : 'WHERE COALESCE(s.is_test_session,0)=0'}
        ORDER BY CASE WHEN s.status='active' THEN 0 ELSE 1 END, s.id DESC LIMIT 1
      `).get()
    }

    if (!session) {
      return res.json({ session: null, rows: [], total: 0, page: 1, limit: 25, summary: null })
    }

    const students = db.prepare(`
      SELECT st.roll, st.student_id, st.reg_no, st.name, st.class, st.dept, st.year, st.photo,
             os.state, os.entry_count, os.exit_count, os.first_entry_at, os.last_entry_at,
             os.last_exit_at, os.last_confidence, os.needs_review, os.review_reason, os.review_status,
             os.reviewed_by, os.reviewed_at,
             dec.decision AS manual_decision, dec.reason AS manual_reason
      FROM students st
      LEFT JOIN occupancy_state os ON os.session_id = ? AND os.student_roll = st.roll
      LEFT JOIN decisions dec ON dec.session_id = ? AND dec.roll = st.roll
      WHERE st.active = 1
      ORDER BY st.roll ASC
    `).all(session.id, session.id)

    let mapped = students.map((r) => {
      let attendanceStatus = 'Absent'
      if (r.manual_decision === 'P') attendanceStatus = 'Present (Manual)'
      else if (r.manual_decision === 'A') attendanceStatus = 'Absent (Manual)'
      else if (r.needs_review || r.state === 'uncertain') attendanceStatus = 'Needs Review'
      else if (r.state === 'inside') attendanceStatus = 'Currently Inside'
      else if (r.state === 'exited') attendanceStatus = 'Exited'
      else if ((r.entry_count || 0) > 0 && (r.exit_count || 0) === 0 && session.status === 'final') attendanceStatus = 'Missing Exit'
      else if ((r.entry_count || 0) > 0) attendanceStatus = 'Present'

      return {
        ...r,
        entry_count: r.entry_count || 0,
        exit_count: r.exit_count || 0,
        last_confidence: r.last_confidence || 0,
        attendance_status: attendanceStatus,
      }
    })

    if (dept && dept !== 'All') {
      mapped = mapped.filter((r) => (r.dept || '').toLowerCase() === String(dept).toLowerCase())
    }
    if (statusFilter && statusFilter !== 'All') {
      mapped = mapped.filter((r) => r.attendance_status.toLowerCase() === String(statusFilter).toLowerCase())
    }
    if (q) {
      const needle = String(q).toLowerCase()
      mapped = mapped.filter((r) =>
        `${r.roll} ${r.name} ${r.reg_no || ''} ${r.student_id || ''}`.toLowerCase().includes(needle)
      )
    }

    const dir = String(sortDir).toLowerCase() === 'desc' ? -1 : 1
    mapped.sort((a, b) => {
      const av = a[sortBy] ?? ''
      const bv = b[sortBy] ?? ''
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
      return String(av).localeCompare(String(bv)) * dir
    })

    const total = mapped.length
    const pNum = Math.max(1, Number(page) || 1)
    const lNum = Math.max(1, Math.min(200, Number(limit) || 25))
    const paged = mapped.slice((pNum - 1) * lNum, pNum * lNum)

    res.json({
      session,
      rows: paged,
      allRowsForExport: mapped,
      total,
      page: pNum,
      limit: lNum,
      summary: getSessionOccupancySummary(db, session.id),
    })
  })

  app.get('/api/attendance/events', auth, (req, res) => {
    const sessionId = req.query.session_id ? Number(req.query.session_id) : null
    const cameraRole = req.query.camera_role
    let sql = 'SELECT * FROM attendance_events WHERE 1=1'
    const params = []
    if (sessionId) {
      sql += ' AND session_id=?'
      params.push(sessionId)
    }
    if (cameraRole && ['entry', 'exit'].includes(cameraRole)) {
      sql += ' AND camera_role=?'
      params.push(cameraRole)
    }
    sql += ' ORDER BY id DESC LIMIT 200'
    res.json({ events: db.prepare(sql).all(...params) })
  })

  app.post('/api/attendance/review', auth, operatorOrAdmin, (req, res) => {
    const { session_id: sessionId, roll, decision, reason } = req.body || {}
    if (!sessionId || !roll || !['P', 'A', 'resolve'].includes(decision) || !reason || reason.trim().length < 3) {
      return res.status(400).json({ error: 'session_id, roll, decision (P/A/resolve), and reason (min 3 chars) required' })
    }
    const me = userName(req.user.id)
    const now = new Date().toISOString()

    db.transaction(() => {
      if (decision === 'P' || decision === 'A') {
        db.prepare('INSERT OR REPLACE INTO decisions VALUES(?,?,?,?,?,?)')
          .run(sessionId, roll, decision, reason.trim(), me, now)
      }
      const exists = db.prepare('SELECT * FROM occupancy_state WHERE session_id=? AND student_roll=?').get(sessionId, roll)
      if (exists) {
        db.prepare(`
          UPDATE occupancy_state
          SET needs_review = 0, review_status = 'reviewed', review_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
          WHERE session_id = ? AND student_roll = ?
        `).run(reason.trim(), me, now, now, sessionId, roll)
      }
    })()

    addAudit(me, `Reviewed attendance for Roll ${roll} in session #${sessionId}: ${decision} (${reason.trim()})`)
    broadcast('attendance_update', { sessionId, roll })
    res.json({ ok: true })
  })

  // ══════════════════════════════════════════════════════
  // UNKNOWN PEOPLE MANAGEMENT
  // ══════════════════════════════════════════════════════
  app.get('/api/unknowns', auth, (req, res) => {
    const { session_id: sessionIdParam, camera_role: cameraRole, review_status: reviewStatus, include_test: includeTest } = req.query
    let sql = `
      SELECT u.*, s.session_name, s.date, s.period, st.name AS associated_name, st.reg_no AS associated_reg_no
      FROM unknown_detections u
      LEFT JOIN sessions s ON s.id = u.session_id
      LEFT JOIN students st ON st.roll = u.associated_roll
      WHERE 1=1
    `
    const params = []
    if (sessionIdParam) {
      sql += ' AND u.session_id=?'
      params.push(Number(sessionIdParam))
    }
    if (cameraRole && ['entry', 'exit'].includes(cameraRole)) {
      sql += ' AND u.camera_role=?'
      params.push(cameraRole)
    }
    if (reviewStatus && reviewStatus !== 'all') {
      sql += ' AND u.review_status=?'
      params.push(reviewStatus)
    }
    if (includeTest !== 'true') {
      sql += ' AND COALESCE(u.is_test, 0) = 0'
    }
    sql += ' ORDER BY u.last_seen_at DESC LIMIT 200'

    const rows = db.prepare(sql).all(...params)
    const entryUnknowns = rows.filter((r) => r.camera_role === 'entry' && r.review_status !== 'dismissed').length
    const exitUnknowns = rows.filter((r) => r.camera_role === 'exit' && r.review_status !== 'dismissed').length
    const unreviewed = rows.filter((r) => r.review_status === 'unreviewed').length
    const flagged = rows.filter((r) => r.review_status === 'flagged').length

    res.json({
      rows,
      stats: {
        uniqueTracks: rows.filter((r) => r.review_status !== 'dismissed').length,
        entryUnknowns,
        exitUnknowns,
        unreviewed,
        flagged,
        estimatedInside: Math.max(0, entryUnknowns - exitUnknowns),
      },
    })
  })

  app.get('/api/unknowns/:id/thumbnail', streamAuth, (req, res) => {
    const row = db.prepare('SELECT thumbnail_path FROM unknown_detections WHERE id=?').get(req.params.id)
    if (!row || !row.thumbnail_path) return res.status(404).json({ error: 'Thumbnail not stored' })
    const full = path.join(UNKNOWNS_DIR, path.basename(row.thumbnail_path))
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'Thumbnail expired or removed' })
    res.sendFile(full)
  })

  app.post('/api/unknowns/:id/review', auth, operatorOrAdmin, (req, res) => {
    const { action, roll, notes } = req.body || {}
    const row = db.prepare('SELECT * FROM unknown_detections WHERE id=?').get(req.params.id)
    if (!row) return res.status(404).json({ error: 'Unknown detection record not found' })

    const me = userName(req.user.id)
    const now = new Date().toISOString()

    if (action === 'delete') {
      if (row.thumbnail_path) {
        try { fs.unlinkSync(path.join(UNKNOWNS_DIR, path.basename(row.thumbnail_path))) } catch {}
      }
      db.prepare('DELETE FROM unknown_detections WHERE id=?').run(row.id)
      addAudit(me, `Deleted unknown detection #${row.id} (${row.track_id})`)
      broadcast('unknown_update', { sessionId: row.session_id })
      return res.json({ ok: true })
    }

    if (action === 'associate') {
      const targetRoll = Number(roll)
      const st = db.prepare('SELECT * FROM students WHERE roll=?').get(targetRoll)
      if (!st) return res.status(404).json({ error: 'Target student not found' })
      if (!notes || notes.trim().length < 3) {
        return res.status(400).json({ error: 'Verification notes (min 3 chars) required to associate unknown track' })
      }
      db.transaction(() => {
        db.prepare(`
          UPDATE unknown_detections
          SET review_status='associated', associated_roll=?, reviewed_by=?, reviewed_at=?, notes=?
          WHERE id=?
        `).run(targetRoll, me, now, notes.trim(), row.id)

        const evIns = db.prepare(`
          INSERT INTO attendance_events(
            event_uid, session_id, student_roll, student_name, reg_no,
            camera_role, event_type, track_id, confidence, event_status,
            occurred_at, is_test, notes, reviewed_by, reviewed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          `manual-assoc-${row.id}`,
          row.session_id,
          st.roll,
          st.name,
          st.reg_no || '',
          row.camera_role,
          row.camera_role,
          row.track_id,
          row.best_confidence || 0,
          'manual_override',
          row.first_seen_at,
          row.is_test || 0,
          `Manually associated from unknown track ${row.track_id}: ${notes.trim()}`,
          me,
          now
        )
        const ev = db.prepare('SELECT * FROM attendance_events WHERE id=?').get(evIns.lastInsertRowid)
        applyOccupancyEvent(db, ev)
      })()
      addAudit(me, `Associated unknown track ${row.track_id} with Roll ${targetRoll} (${st.name})`)
      broadcast('attendance_update', { sessionId: row.session_id })
      return res.json({ ok: true })
    }

    const statusMap = {
      mark_reviewed: 'reviewed',
      dismiss: 'dismissed',
      flag_suspicious: 'flagged',
    }
    const nextStatus = statusMap[action]
    if (!nextStatus) return res.status(400).json({ error: 'Invalid review action' })

    db.prepare(`
      UPDATE unknown_detections
      SET review_status=?, reviewed_by=?, reviewed_at=?, notes=COALESCE(?, notes)
      WHERE id=?
    `).run(nextStatus, me, now, notes || null, row.id)
    addAudit(me, `Unknown track ${row.track_id} marked ${nextStatus}`)
    broadcast('unknown_update', { sessionId: row.session_id })
    res.json({ ok: true })
  })

  // ══════════════════════════════════════════════════════
  // ANALYTICS & REPORTS
  // ══════════════════════════════════════════════════════
  app.get('/api/analytics', auth, (req, res) => {
    const sessionIdParam = req.query.session_id ? Number(req.query.session_id) : null
    const sessions = db.prepare(`
      SELECT s.*, sb.name AS subject
      FROM sessions s LEFT JOIN subjects sb ON sb.id = s.subject_id
      WHERE COALESCE(s.is_test_session, 0) = 0
      ORDER BY s.id DESC
    `).all()

    const targetSession = sessionIdParam
      ? sessions.find((s) => s.id === sessionIdParam) || sessions[0]
      : sessions.find((s) => s.status === 'active') || sessions[0]

    const totalStudents = db.prepare('SELECT COUNT(*) c FROM students WHERE active=1').get().c
    const summary = targetSession ? getSessionOccupancySummary(db, targetSession.id) : null

    // Entry & exit timeline + cumulative occupancy curve for target session
    let occupancyTimeline = []
    let lateArrivals = { onTime: 0, late5to15: 0, lateOver15: 0 }
    if (targetSession) {
      const evs = db.prepare(`
        SELECT camera_role, occurred_at, student_roll
        FROM attendance_events
        WHERE session_id=?
        ORDER BY occurred_at ASC
      `).all(targetSession.id)

      const buckets = new Map()
      let runningOccupancy = 0
      let peakOccupancy = 0
      const startRef = targetSession.active_started_at ? new Date(targetSession.active_started_at).getTime() : null
      const seenEntryRolls = new Set()

      for (const e of evs) {
        const key = e.occurred_at.slice(11, 16) // HH:MM UTC
        if (!buckets.has(key)) buckets.set(key, { time: key, entries: 0, exits: 0, occupancy: runningOccupancy })
        const b = buckets.get(key)
        if (e.camera_role === 'entry') {
          b.entries++
          runningOccupancy++
          if (e.student_roll && !seenEntryRolls.has(e.student_roll)) {
            seenEntryRolls.add(e.student_roll)
            if (startRef) {
              const diffMin = (new Date(e.occurred_at).getTime() - startRef) / 60000
              if (diffMin <= 5) lateArrivals.onTime++
              else if (diffMin <= 15) lateArrivals.late5to15++
              else lateArrivals.lateOver15++
            }
          }
        } else {
          b.exits++
          runningOccupancy = Math.max(0, runningOccupancy - 1)
        }
        b.occupancy = runningOccupancy
        if (runningOccupancy > peakOccupancy) peakOccupancy = runningOccupancy
      }
      occupancyTimeline = Array.from(buckets.values())
    }

    const sessionAttendance = sessions.slice(0, 12).map((s) => {
      const sum = getSessionOccupancySummary(db, s.id)
      return {
        id: s.id,
        label: `${s.date} P${s.period}`,
        subject: s.subject || 'Session',
        status: s.status,
        attended: sum.attendedStudents,
        total: sum.totalRegistered,
        attendancePct: sum.attendancePct,
        unknowns: sum.unknownUniqueTracks,
      }
    })

    const unknownStats = db.prepare(`
      SELECT
        COUNT(*) AS total_tracks,
        SUM(CASE WHEN camera_role='entry' THEN 1 ELSE 0 END) AS entry_tracks,
        SUM(CASE WHEN camera_role='exit' THEN 1 ELSE 0 END) AS exit_tracks,
        SUM(CASE WHEN review_status='dismissed' THEN 1 ELSE 0 END) AS dismissed,
        SUM(CASE WHEN review_status='flagged' THEN 1 ELSE 0 END) AS flagged,
        SUM(CASE WHEN review_status='associated' THEN 1 ELSE 0 END) AS associated,
        SUM(CASE WHEN review_status='unreviewed' THEN 1 ELSE 0 END) AS unreviewed
      FROM unknown_detections
      WHERE COALESCE(is_test, 0) = 0
    `).get()

    const camHealth = db.prepare(`
      SELECT camera_role,
        COUNT(*) AS checks,
        SUM(CASE WHEN status='healthy' THEN 1 ELSE 0 END) AS healthy_checks,
        AVG(latency_ms) AS avg_latency_ms
      FROM camera_health_logs
      GROUP BY camera_role
    `).all()

    const peakOccupancy = occupancyTimeline.reduce((m, x) => Math.max(m, x.occupancy), summary?.registeredInside || 0)
    const falsePositiveRate = unknownStats.total_tracks > 0
      ? Math.round((unknownStats.dismissed / unknownStats.total_tracks) * 100)
      : null

    res.json({
      targetSession,
      totalStudents,
      summary,
      peakOccupancy,
      occupancyTimeline,
      lateArrivals,
      sessionAttendance,
      unknownStats,
      cameraUptime: camHealth,
      falsePositiveReviewRatePct: falsePositiveRate,
      dataClassification: {
        attendanceRate: 'measured',
        entryExitTimeline: 'measured',
        peakOccupancy: 'measured',
        unknownInsideEstimate: 'estimated',
        recognitionAccuracy: 'unavailable',
        antiSpoofingValidation: 'unavailable',
      },
    })
  })

  app.get('/api/summary', auth, (req, res) => {
    const subjectId = req.query.subject_id ? Number(req.query.subject_id) : null
    let subs = db.prepare('SELECT * FROM subjects').all()
    if (subjectId) subs = subs.filter((x) => x.id === subjectId)
    const ids = subs.map((x) => x.id)
    const classes = subs.map((x) => x.class)
    const sessions = db.prepare('SELECT id,subject_id,period,date,status,approved_by FROM sessions WHERE COALESCE(is_test_session,0)=0 ORDER BY date DESC, period')
      .all()
      .filter((x) => ids.includes(x.subject_id))
      .map((x) => {
        const sb = subs.find((y) => y.id === x.subject_id)
        return { ...x, subject: sb ? sb.name : '', class: sb ? sb.class : '' }
      })
    const finalIds = sessions.filter((x) => x.status === 'final').map((x) => x.id)
    const recs = finalIds.length
      ? db.prepare('SELECT session_id,roll,status FROM records').all().filter((r) => finalIds.includes(r.session_id))
      : []
    const students = db.prepare('SELECT roll,name,reg_no,photo,class FROM students ORDER BY roll').all()
      .filter((st) => classes.length === 0 || classes.includes(st.class))
      .map((st) => {
        const m = recs.filter((r) => r.roll === st.roll)
        const present = m.filter((r) => r.status === 'P').length
        const absent = m.filter((r) => r.status === 'A').length
        const pending = m.filter((r) => r.status === '?').length
        const conducted = present + absent
        return { ...st, conducted, present, absent, pending, pct: conducted ? Math.round((present / conducted) * 100) : 0 }
      })
    res.json({ sessions, students })
  })

  // ══════════════════════════════════════════════════════
  // SYSTEM HEALTH, LOGS, SETTINGS & TEST MODE
  // ══════════════════════════════════════════════════════
  app.get('/api/health', auth, async (req, res) => {
    const aiRes = await getAiStatus()
    const dbStats = {
      ok: true,
      students: db.prepare('SELECT COUNT(*) c FROM students').get().c,
      biometricTemplates: db.prepare('SELECT COUNT(*) c FROM biometric_templates').get().c,
      sessions: db.prepare('SELECT COUNT(*) c FROM sessions').get().c,
      attendanceEvents: db.prepare('SELECT COUNT(*) c FROM attendance_events').get().c,
      unknownDetections: db.prepare('SELECT COUNT(*) c FROM unknown_detections').get().c,
    }
    const mem = process.memoryUsage()
    res.json({
      backend: {
        ok: true,
        uptime_s: Math.round(process.uptime()),
        rss_mb: Math.round(mem.rss / (1024 * 1024)),
        heap_used_mb: Math.round(mem.heapUsed / (1024 * 1024)),
        node_version: process.version,
      },
      database: dbStats,
      ai: aiRes.ok ? { ok: true, ...aiRes.data } : { ok: false, error: aiRes.data?.error || 'AI server unreachable' },
      liveness: {
        status: 'experimental_heuristic_only',
        note: 'No dedicated anti-spoofing/PAD neural model is bundled. Static observations are flagged for manual review only.',
      },
      logs: db.prepare('SELECT * FROM system_logs ORDER BY id DESC LIMIT 40').all(),
      audit: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 40').all(),
    })
  })

  app.get('/api/audit', auth, (req, res) => {
    res.json(db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 100').all())
  })

  app.get('/api/settings', auth, (req, res) => {
    const rows = db.prepare('SELECT key, value, updated_at, updated_by FROM system_settings').all()
    const settings = Object.fromEntries(rows.map((r) => [r.key, r.value]))
    res.json({ settings, rows })
  })

  app.put('/api/settings', auth, adminOnly, async (req, res) => {
    const updates = req.body || {}
    if (updates.connection_profile !== undefined && !['normal', 'low_latency', 'high_stability', 'resource_saving'].includes(String(updates.connection_profile))) {
      return res.status(400).json({ error: 'Invalid connection_profile. Must be normal, low_latency, high_stability, or resource_saving.' })
    }
    const now = new Date().toISOString()
    const me = userName(req.user.id)
    const stmt = db.prepare('INSERT OR REPLACE INTO system_settings(key, value, updated_at, updated_by) VALUES(?,?,?,?)')
    db.transaction(() => {
      for (const [k, v] of Object.entries(updates)) {
        if (k.length > 0 && v !== undefined && v !== null) {
          stmt.run(k, String(v), now, me)
        }
      }
    })()
    await pushSettingsToAi(db, INTERNAL_SECRET)
    addAudit(me, `Updated system settings (${Object.keys(updates).join(', ')})`)
    res.json({ ok: true })
  })

  // Test Mode (isolated from production attendance)
  app.post('/api/test-mode/video', auth, adminOnly, (req, res) => {
    if (getSetting(db, 'test_mode_enabled', 'false') !== 'true') {
      return res.status(403).json({ error: 'Enable Test Mode in Settings first' })
    }
    testVideoUpload.single('video')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message })
      if (!req.file) return res.status(400).json({ error: 'Test video file required' })
      const role = req.body?.role === 'exit' ? 'exit' : 'entry'
      await pushSettingsToAi(db, INTERNAL_SECRET)
      await pushTemplatesToAi(db)
      const r = await aiFetch(`/camera/${role}/start`, {
        method: 'POST',
        body: JSON.stringify({
          source_mode: 'test_video',
          test_video_path: req.file.path,
          is_test_session: true,
        }),
      })
      addAudit(userName(req.user.id), `Started TEST MODE video playback on ${role} camera`)
      res.status(r.ok ? 200 : 400).json(r.data)
    })
  })

  app.post('/api/test-mode/run-scenario', auth, adminOnly, async (req, res) => {
    if (getSetting(db, 'test_mode_enabled', 'false') !== 'true') {
      return res.status(403).json({ error: 'Enable Test Mode in Settings first' })
    }

    // Create an isolated test session
    const subj = db.prepare('SELECT id, class FROM subjects LIMIT 1').get()
    if (!subj) return res.status(400).json({ error: 'No subject found' })
    const now = new Date().toISOString()
    const today = now.slice(0, 10)
    const testPeriod = Math.floor(100 + (Date.now() % 899))
    const info = db.prepare(`
      INSERT INTO sessions(class, subject_id, period, date, status, created_by, session_name, active_started_at, operator_name, is_test_session)
      VALUES(?,?,?,?,'active',?,?,?,?,1)
    `).run(subj.class, subj.id, testPeriod, today, userName(req.user.id), `TEST MODE Verification ${now.slice(11, 19)}`, now, userName(req.user.id))
    const testSessionId = info.lastInsertRowid

    // Stop other active test sessions
    db.prepare("UPDATE sessions SET status='stopped' WHERE is_test_session=1 AND status='active' AND id!=?").run(testSessionId)

    // Pick first enrolled student with photo for deterministic real AI pipeline test
    const st = db.prepare('SELECT * FROM students WHERE active=1 AND photo IS NOT NULL LIMIT 1').get()
    if (!st) return res.status(400).json({ error: 'No enrolled student photo available for test scenario' })

    const photoPath = path.join(photosDir, st.photo)
    if (!fs.existsSync(photoPath)) return res.status(400).json({ error: 'Student photo missing on disk' })

    await pushSettingsToAi(db, INTERNAL_SECRET)
    await pushTemplatesToAi(db)

    const b64 = fs.readFileSync(photoPath).toString('base64')
    const results = []
    // Send 3 entry frames -> should confirm 1 entry event, suppress duplicates
    for (let i = 0; i < 3; i++) {
      const aiStep = await aiFetch('/camera/entry/test-frame', {
        method: 'POST',
        body: JSON.stringify({ frame: b64, sync: true }),
      })
      if (aiStep.ok && aiStep.data?.events) {
        for (const ev of aiStep.data.events) {
          results.push(processIncomingEvent(db, { ...ev, session_id: testSessionId, is_test: true }))
        }
      }
    }

    const summary = getSessionOccupancySummary(db, testSessionId)
    broadcast('session_update', { sessionId: testSessionId, status: 'active' })
    addAudit(userName(req.user.id), `Executed isolated Test Mode scenario on session #${testSessionId}`)
    res.json({ ok: true, testSessionId, eventsProcessed: results.length, summary })
  })

  // Register CampusVision Multi-Camera VMS, Campus Hierarchy, Staff Verification, Investigation, Recordings & RBAC routes
  registerVmsRoutes(app, { db, auth, streamAuth, broadcast, userName, addAudit, getSetting })

  // Serve built React SPA when present (single-container Cloud Run / Render Web Service)
  const clientDistDir = path.join(__dirname, '..', 'client', 'dist')
  const clientDistIndex = path.join(clientDistDir, 'index.html')
  if (fs.existsSync(clientDistIndex)) {
    app.use(express.static(clientDistDir))
    app.get(/^(?!\/api\/|\/photos\/|\/ws|\/healthz).*/, (req, res) => {
      res.sendFile(clientDistIndex)
    })
  }

  // Periodic retention helper exposed for index.js
  app.locals.purgeExpiredUnknowns = () => purgeExpiredUnknowns(db)

  return app
}

module.exports = { createApp }
