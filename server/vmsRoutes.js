const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const https = require('https')
const path = require('path')
const bcrypt = require('bcryptjs')
const multer = require('multer')

const {
  encryptText,
  decryptText,
  isValidIpv4,
  isValidSubnetMask,
  isValidHostOrIp,
  parseRtspUrl,
  buildRtspUrl,
  maskSecretsInText,
} = require('./crypto')
const { applyOccupancyEvent } = require('./db')
const {
  AI_BASE_URL,
  aiFetch,
  pushSettingsToAi,
  pushAllCamerasToAi,
  pushTemplatesToAi,
} = require('./aiClient')
const {
  STAFF_VIDEOS_DIR,
  RECORDINGS_DIR,
  UNKNOWNS_DIR,
  addSystemLog,
  purgeExpiredUnknowns,
  resetOperationalData,
} = require('./attendanceService')

const VALID_ROLES = [
  'admin',
  'super_admin',
  'campus_admin',
  'security_operator',
  'faculty',
  'attendance_reviewer',
  'reviewer',
  'auditor',
]

function normalizeRole(role) {
  return role === 'admin' ? 'super_admin' : role
}

function getRolePermissions(role) {
  const norm = normalizeRole(role)
  const map = {
    super_admin: [
      'overview:view', 'cameras:view', 'cameras:operate', 'cameras:manage',
      'recordings:view', 'recordings:manage', 'attendance:view', 'attendance:review',
      'students:manage', 'staff:verify', 'staff:review', 'analytics:view',
      'analytics:export', 'health:view', 'users:manage', 'settings:manage', 'audit:view',
    ],
    campus_admin: [
      'overview:view', 'cameras:view', 'cameras:operate', 'cameras:manage',
      'recordings:view', 'attendance:view', 'attendance:review', 'students:manage',
      'staff:verify', 'staff:review', 'analytics:view', 'analytics:export', 'health:view', 'audit:view',
    ],
    security_operator: [
      'overview:view', 'cameras:view', 'cameras:operate', 'recordings:view',
      'recordings:manage', 'attendance:view', 'analytics:view', 'health:view',
    ],
    faculty: [
      'overview:view', 'cameras:view', 'attendance:view', 'attendance:review',
      'staff:verify', 'staff:review', 'analytics:view', 'analytics:export',
    ],
    attendance_reviewer: [
      'overview:view', 'cameras:view', 'recordings:view', 'attendance:view',
      'attendance:review', 'staff:review', 'analytics:view', 'analytics:export',
    ],
    reviewer: [
      'overview:view', 'cameras:view', 'attendance:view', 'analytics:view', 'health:view',
    ],
    auditor: [
      'overview:view', 'attendance:view', 'analytics:view', 'analytics:export', 'health:view', 'audit:view',
    ],
  }
  return map[norm] || []
}

function hasPermission(role, perm) {
  return getRolePermissions(role).includes(perm)
}

function streamVideoWithRange(req, res, filePath, defaultMime = 'video/mp4') {
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Media file not found' })
  }
  const stat = fs.statSync(filePath)
  const total = stat.size
  const range = req.headers.range
  const ext = path.extname(filePath).toLowerCase()
  const mime = ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : defaultMime

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-')
    const start = parseInt(parts[0], 10)
    const end = parts[1] ? parseInt(parts[1], 10) : total - 1
    if (Number.isNaN(start) || start >= total || end >= total) {
      return res.status(416).set('Content-Range', `bytes */${total}`).end()
    }
    const chunkSize = end - start + 1
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mime,
    })
    fs.createReadStream(filePath, { start, end }).pipe(res)
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': mime,
    })
    fs.createReadStream(filePath).pipe(res)
  }
}

function registerVmsRoutes(app, deps) {
  const { db, auth, streamAuth, broadcast, userName, addAudit, getSetting } = deps

  const requirePerm = (perm) => (req, res, next) => {
    if (!req.user || !hasPermission(req.user.role, perm)) {
      return res.status(403).json({ error: `Permission denied (${perm} required)` })
    }
    next()
  }

  const staffVideoUpload = multer({
    dest: STAFF_VIDEOS_DIR,
    limits: { fileSize: 150 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (file.mimetype.startsWith('video/') || /\.(mp4|webm|mov|mkv)$/i.test(file.originalname || '')) {
        cb(null, true)
      } else {
        cb(new Error('Only video uploads (MP4/WebM/MOV) are permitted for classroom evidence'))
      }
    },
  })

  function sanitizeCameraRow(r, aiCams = {}, aiOnline = false) {
    const zone = r.zone_json ? (() => { try { return JSON.parse(r.zone_json) } catch { return null } })() : null
    const live = aiCams[r.camera_uid] || aiCams[r.role] || {
      camera_uid: r.camera_uid,
      role: r.role,
      status: aiOnline ? 'disconnected' : 'ai_offline',
      fps: 0,
      processing_fps: 0,
      latency_ms: 0,
      resolution: r.resolution || '—',
      reconnect_attempts: 0,
      faces_detected: 0,
    }
    return {
      ...r,
      rtsp_url_enc: undefined,
      substream_url_enc: undefined,
      zone,
      masked_url: r.has_credentials
        ? `rtsp://****:****@${r.ip_address}:${r.port}${r.stream_path}`
        : `rtsp://${r.ip_address}:${r.port}${r.stream_path}`,
      live,
    }
  }

  // ══════════════════════════════════════════════════════
  // CAMPUS TOPOLOGY & MAP
  // ══════════════════════════════════════════════════════
  app.get('/api/campus/hierarchy', auth, (req, res) => {
    const campuses = db.prepare('SELECT * FROM campuses ORDER BY id ASC').all()
    const buildings = db.prepare('SELECT * FROM buildings ORDER BY id ASC').all()
    const floors = db.prepare('SELECT * FROM floors ORDER BY building_id ASC, floor_number ASC').all()
    const rooms = db.prepare('SELECT * FROM rooms ORDER BY building_id ASC, id ASC').all()
    const cams = db.prepare(`
      SELECT id, camera_uid, name, role, building_id, floor_id, room_id, physical_location, status, enabled, attendance_eligible, ip_address
      FROM cameras ORDER BY id ASC
    `).all()
    const groups = db.prepare('SELECT * FROM camera_groups ORDER BY id ASC').all()
    const members = db.prepare('SELECT * FROM camera_group_members ORDER BY group_id ASC, sort_order ASC').all()

    res.json({
      campuses,
      buildings,
      floors,
      rooms,
      cameras: cams,
      groups: groups.map((g) => ({
        ...g,
        camera_uids: members.filter((m) => m.group_id === g.id).map((m) => m.camera_uid),
      })),
    })
  })

  app.post('/api/campus/buildings', auth, requirePerm('cameras:manage'), (req, res) => {
    const { campus_id = 1, code, name, floors_count = 2, map_x = 50, map_y = 50 } = req.body || {}
    if (!code || !name) return res.status(400).json({ error: 'Building code and name are required' })
    const now = new Date().toISOString()
    try {
      const info = db.prepare(`
        INSERT INTO buildings(campus_id, code, name, floors_count, status, map_x, map_y, created_at)
        VALUES(?,?,?,?,'active',?,?,?)
      `).run(Number(campus_id), String(code).trim(), String(name).trim(), Number(floors_count), Number(map_x), Number(map_y), now)
      db.prepare('INSERT OR IGNORE INTO floors(building_id, floor_number, name, created_at) VALUES(?,0,?,?)')
        .run(info.lastInsertRowid, 'Ground Floor', now)
      addAudit(userName(req.user.id), `Created building ${name} (${code})`)
      res.json({ ok: true, id: info.lastInsertRowid })
    } catch {
      res.status(409).json({ error: 'Building code already exists on this campus' })
    }
  })

  app.post('/api/campus/rooms', auth, requirePerm('cameras:manage'), (req, res) => {
    const { building_id, floor_id, code, name, room_type = 'classroom', department = 'CSE', capacity = 60 } = req.body || {}
    if (!building_id || !code || !name) return res.status(400).json({ error: 'building_id, code, and name are required' })
    const floor = floor_id
      ? db.prepare('SELECT id FROM floors WHERE id=?').get(floor_id)
      : db.prepare('SELECT id FROM floors WHERE building_id=? ORDER BY floor_number ASC LIMIT 1').get(building_id)
    if (!floor) return res.status(404).json({ error: 'Floor not found for building' })
    const now = new Date().toISOString()
    try {
      const info = db.prepare(`
        INSERT INTO rooms(floor_id, building_id, code, name, room_type, department, capacity, created_at)
        VALUES(?,?,?,?,?,?,?,?)
      `).run(floor.id, Number(building_id), String(code).trim(), String(name).trim(), room_type, department, Number(capacity), now)
      addAudit(userName(req.user.id), `Created room ${name} (${code})`)
      res.json({ ok: true, id: info.lastInsertRowid })
    } catch {
      res.status(409).json({ error: 'Room code already exists in this building' })
    }
  })

  // ══════════════════════════════════════════════════════
  // MULTI-CAMERA REGISTRY, DISCOVERY, GROUPS & LAYOUTS
  // ══════════════════════════════════════════════════════
  app.get('/api/cameras/registry', auth, requirePerm('cameras:view'), async (req, res) => {
    const rows = db.prepare(`
      SELECT c.*, b.name AS building_name, f.name AS floor_name, r.name AS room_name, r.code AS room_code
      FROM cameras c
      LEFT JOIN buildings b ON b.id = c.building_id
      LEFT JOIN floors f ON f.id = c.floor_id
      LEFT JOIN rooms r ON r.id = c.room_id
      ORDER BY CASE WHEN c.camera_uid='entry' THEN 0 WHEN c.camera_uid='exit' THEN 1 ELSE 2 END, c.id ASC
    `).all()
    const aiRes = await aiFetch('/status', { method: 'GET' })
    const aiCams = (aiRes.ok && aiRes.data && aiRes.data.cameras) || {}
    res.json({
      cameras: rows.map((r) => sanitizeCameraRow(r, aiCams, aiRes.ok)),
      aiOnline: aiRes.ok,
    })
  })

  app.post('/api/cameras', auth, requirePerm('cameras:manage'), async (req, res) => {
    const body = req.body || {}
    const rawName = (body.name || '').trim()
    const role = body.role || 'classroom'
    const allowedRoles = ['entry', 'exit', 'classroom', 'corridor', 'laboratory', 'library', 'common_area', 'parking', 'other']
    if (!rawName) return res.status(400).json({ error: 'Camera name required' })
    if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Invalid camera role' })

    const rawUrl = (body.rtsp_url || '').trim()
    let ip = (body.ip_address || '').trim()
    let port = Number(body.port || 554)
    let streamPath = (body.stream_path || '/stream1').trim()
    let rtspFull = ''
    let hasCredentials = 0

    if (rawUrl) {
      const parsed = parseRtspUrl(rawUrl)
      if (!parsed.valid) return res.status(400).json({ error: parsed.error })
      ip = parsed.ip
      port = parsed.port
      streamPath = parsed.streamPath
      rtspFull = rawUrl
      hasCredentials = parsed.hasCredentials ? 1 : 0
    } else {
      if (!isValidHostOrIp(ip)) return res.status(400).json({ error: 'Valid IPv4 address or hostname is required' })
      if (!Number.isInteger(port) || port < 1 || port > 65535) return res.status(400).json({ error: 'Port must be between 1 and 65535' })
      if (!streamPath.startsWith('/')) streamPath = '/' + streamPath
      const u = body.username || ''
      const p = body.password || ''
      hasCredentials = u || p ? 1 : 0
      rtspFull = buildRtspUrl({ username: u, password: p, ip, port, streamPath })
    }

    const subnetMask = (body.subnet_mask || '255.255.255.0').trim()
    if (!isValidSubnetMask(subnetMask)) return res.status(400).json({ error: 'Invalid subnet mask' })
    if (body.gateway && !isValidIpv4(body.gateway.trim())) return res.status(400).json({ error: 'Invalid gateway IPv4 address' })
    if (body.management_ip && !isValidHostOrIp(body.management_ip.trim())) return res.status(400).json({ error: 'Invalid management IP' })

    const uidBase = (body.camera_uid || `cam-${rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 16)}`).replace(/^-|-$/g, '')
    const camUid = db.prepare('SELECT id FROM cameras WHERE camera_uid=?').get(uidBase)
      ? `${uidBase}-${Date.now().toString().slice(-4)}`
      : uidBase

    const subPath = body.substream_path || '/stream2'
    const parsedFull = parseRtspUrl(rtspFull)
    const subFull = parsedFull.valid
      ? buildRtspUrl({ username: parsedFull.username, password: parsedFull.password, ip, port, streamPath: subPath })
      : ''

    const now = new Date().toISOString()
    const me = userName(req.user.id)
    const info = db.prepare(`
      INSERT INTO cameras(
        camera_uid, name, manufacturer, model, serial_number, management_ip,
        ip_address, port, stream_path, substream_path, onvif_endpoint, protocol,
        rtsp_url_enc, substream_url_enc, has_credentials, codec, codec_preference,
        fps_target, transport, connect_timeout_ms, read_timeout_ms, subnet_mask, gateway,
        campus_id, building_id, floor_id, room_id, physical_location, direction, role,
        enabled, attendance_eligible, recording_policy, created_at, updated_at, updated_by
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      camUid, rawName, body.manufacturer || 'Campus IP CCTV', body.model || 'RTSP Camera',
      body.serial_number || null, body.management_ip || null, ip, port, streamPath, subPath,
      body.onvif_endpoint || null, body.protocol || 'rtsp', encryptText(rtspFull),
      subFull ? encryptText(subFull) : null, hasCredentials, body.codec_preference || 'auto',
      body.codec_preference || 'auto', Number(body.fps_target || 15),
      body.transport === 'udp' ? 'udp' : 'tcp',
      Math.max(1000, Math.min(30000, Number(body.connect_timeout_ms || 8000))),
      Math.max(1000, Math.min(30000, Number(body.read_timeout_ms || 5000))),
      subnetMask, body.gateway || null, 1, body.building_id || 1, body.floor_id || 1,
      body.room_id || 1, body.physical_location || '', body.direction || 'general', role,
      body.enabled === false ? 0 : 1, body.attendance_eligible === false ? 0 : 1,
      body.recording_policy || 'event', now, now, me
    )

    if (body.group_id) {
      db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(?,?,?)')
        .run(Number(body.group_id), camUid, 99)
    }

    await pushAllCamerasToAi(db)
    addAudit(me, `Registered camera ${rawName} [${camUid}] (${ip}:${port})`)
    broadcast('camera_update', { cameraUid: camUid })
    const created = db.prepare('SELECT * FROM cameras WHERE id=?').get(info.lastInsertRowid)
    res.json({ ok: true, camera: sanitizeCameraRow(created) })
  })

  app.delete('/api/cameras/:camUid', auth, requirePerm('cameras:manage'), async (req, res) => {
    const { camUid } = req.params
    if (['entry', 'exit'].includes(camUid)) {
      return res.status(409).json({ error: 'Primary Entry and Exit attendance cameras cannot be deleted (disable instead).' })
    }
    const cam = db.prepare('SELECT * FROM cameras WHERE camera_uid=?').get(camUid)
    if (!cam) return res.status(404).json({ error: 'Camera not found' })
    await aiFetch(`/camera/${encodeURIComponent(camUid)}/stop`, { method: 'POST' })
    db.prepare('DELETE FROM camera_group_members WHERE camera_uid=?').run(camUid)
    db.prepare('DELETE FROM cameras WHERE camera_uid=?').run(camUid)
    await pushAllCamerasToAi(db)
    addAudit(userName(req.user.id), `Removed camera ${cam.name} [${camUid}]`)
    broadcast('camera_update', { cameraUid: camUid })
    res.json({ ok: true })
  })

  app.post('/api/cameras/discover', auth, requirePerm('cameras:manage'), async (req, res) => {
    const r = await aiFetch('/cameras/discover', { method: 'POST', timeoutMs: 7000 })
    if (!r.ok) return res.status(503).json({ error: 'AI service unavailable for ONVIF WS-Discovery' })
    res.json(r.data)
  })

  app.post('/api/cameras/:camUid/onvif-probe', auth, requirePerm('cameras:view'), async (req, res) => {
    const { camUid } = req.params
    const cam = db.prepare('SELECT * FROM cameras WHERE camera_uid=? OR role=?').get(camUid, camUid)
    const target = req.body?.onvif_endpoint || req.body?.ip_address || cam?.onvif_endpoint || cam?.management_ip || cam?.ip_address
    const r = await aiFetch(`/camera/${encodeURIComponent(camUid)}/onvif-probe`, {
      method: 'POST',
      body: JSON.stringify({ onvif_endpoint: target, ip_address: cam?.ip_address }),
      timeoutMs: 8000,
    })
    res.status(r.ok ? 200 : 503).json(r.data || { supported: false, detail: 'AI service unreachable' })
  })

  app.get('/api/cameras/:camUid/snapshot', streamAuth, (req, res) => {
    const { camUid } = req.params
    const width = Number(req.query.width || 720)
    const target = new URL(`${AI_BASE_URL()}/camera/${encodeURIComponent(camUid)}/snapshot?width=${width}`)
    const mod = target.protocol === 'https:' ? https : http
    const serveEdgeFallback = () => {
      const snap = app.locals.edgeState?.snapshots?.get(camUid)
      if (snap && Date.now() - snap.updatedAt < 15000) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache, no-store' })
        res.end(snap.jpg)
        return
      }
      if (!res.headersSent) res.status(503).json({ error: 'AI snapshot server offline' })
    }
    const proxyReq = mod.get(target, (proxyRes) => {
      if (proxyRes.statusCode !== 200) {
        proxyRes.resume()
        serveEdgeFallback()
        return
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache, no-store' })
      proxyRes.pipe(res)
    })
    proxyReq.on('error', serveEdgeFallback)
  })

  // Camera Groups & Saved Layouts
  app.get('/api/camera-groups', auth, (req, res) => {
    const groups = db.prepare('SELECT * FROM camera_groups ORDER BY id ASC').all()
    const members = db.prepare('SELECT * FROM camera_group_members ORDER BY sort_order ASC').all()
    res.json({
      groups: groups.map((g) => ({
        ...g,
        camera_uids: members.filter((m) => m.group_id === g.id).map((m) => m.camera_uid),
      })),
    })
  })

  app.post('/api/camera-groups', auth, requirePerm('cameras:manage'), (req, res) => {
    const { name, group_type = 'custom', description = '', building_id = null, department = '', camera_uids = [] } = req.body || {}
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Group name required' })
    const now = new Date().toISOString()
    try {
      const info = db.prepare(`
        INSERT INTO camera_groups(name, group_type, description, building_id, department, created_by, created_at)
        VALUES(?,?,?,?,?,?,?)
      `).run(String(name).trim(), group_type, description, building_id, department, userName(req.user.id), now)
      const insMem = db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(?,?,?)')
      ;(Array.isArray(camera_uids) ? camera_uids : []).forEach((uid, i) => insMem.run(info.lastInsertRowid, uid, i))
      addAudit(userName(req.user.id), `Created camera group "${name}"`)
      res.json({ ok: true, id: info.lastInsertRowid })
    } catch {
      res.status(409).json({ error: 'Camera group name already exists' })
    }
  })

  app.put('/api/camera-groups/:id/members', auth, requirePerm('cameras:manage'), (req, res) => {
    const gid = Number(req.params.id)
    const { camera_uids = [] } = req.body || {}
    db.transaction(() => {
      db.prepare('DELETE FROM camera_group_members WHERE group_id=?').run(gid)
      const ins = db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(?,?,?)')
      ;(Array.isArray(camera_uids) ? camera_uids : []).forEach((uid, idx) => ins.run(gid, uid, idx))
    })()
    res.json({ ok: true })
  })

  app.delete('/api/camera-groups/:id', auth, requirePerm('cameras:manage'), (req, res) => {
    db.prepare('DELETE FROM camera_group_members WHERE group_id=?').run(req.params.id)
    db.prepare('DELETE FROM camera_groups WHERE id=?').run(req.params.id)
    res.json({ ok: true })
  })

  app.get('/api/camera-layouts', auth, (req, res) => {
    const rows = db.prepare('SELECT * FROM camera_layouts WHERE is_shared=1 OR owner_id=? ORDER BY id ASC').all(req.user.id)
    res.json({
      layouts: rows.map((r) => ({ ...r, tiles: JSON.parse(r.tiles_json || '[]') })),
    })
  })

  app.post('/api/camera-layouts', auth, requirePerm('cameras:view'), (req, res) => {
    const { name, grid_mode = '2x2', tiles = [] } = req.body || {}
    if (!name) return res.status(400).json({ error: 'Layout name required' })
    const now = new Date().toISOString()
    db.prepare(`
      INSERT INTO camera_layouts(name, grid_mode, owner_id, is_shared, tiles_json, created_at, updated_at)
      VALUES(?,?,?,1,?,?,?)
      ON CONFLICT(name) DO UPDATE SET grid_mode=excluded.grid_mode, tiles_json=excluded.tiles_json, updated_at=excluded.updated_at
    `).run(String(name).trim(), grid_mode, req.user.id, JSON.stringify(tiles), now, now)
    res.json({ ok: true })
  })

  // ══════════════════════════════════════════════════════
  // STAFF MOBILE PORTAL & VIDEO CROSS-VERIFICATION
  // ══════════════════════════════════════════════════════
  app.get('/api/staff/timetable', auth, (req, res) => {
    const today = new Date().toISOString().slice(0, 10)
    const schedules = db.prepare(`
      SELECT cs.*, sb.name AS subject_name, r.name AS room_name, r.code AS room_code
      FROM class_schedules cs
      LEFT JOIN subjects sb ON sb.id = cs.subject_id
      LEFT JOIN rooms r ON r.id = cs.room_id
      WHERE cs.active = 1
      ORDER BY cs.period ASC, cs.id ASC
    `).all()

    const todaySessions = db.prepare(`
      SELECT s.*, sb.name AS subject_name
      FROM sessions s
      LEFT JOIN subjects sb ON sb.id = s.subject_id
      WHERE s.date = ? OR s.status = 'active'
      ORDER BY s.id DESC
    `).all(today)

    res.json({ schedules, sessions: todaySessions })
  })

  app.get('/api/staff/verifications', auth, (req, res) => {
    const isAdminOrReviewer = hasPermission(req.user.role, 'staff:review')
    const mineOnly = req.query.mine === 'true' || normalizeRole(req.user.role) === 'faculty'
    const params = []
    let sql = `
      SELECT sv.*, sb.name AS subject_name, sb.class AS subject_class,
             s.session_name, s.date AS session_date
      FROM staff_verifications sv
      LEFT JOIN subjects sb ON sb.id = sv.subject_id
      LEFT JOIN sessions s ON s.id = sv.session_id
      WHERE 1=1
    `
    if (mineOnly && !['super_admin', 'campus_admin', 'auditor', 'attendance_reviewer'].includes(normalizeRole(req.user.role))) {
      sql += ' AND sv.staff_user_id = ?'
      params.push(req.user.id)
    } else if (req.query.session_id) {
      sql += ' AND sv.session_id = ?'
      params.push(Number(req.query.session_id))
    } else if (!isAdminOrReviewer) {
      sql += ' AND sv.staff_user_id = ?'
      params.push(req.user.id)
    }
    sql += ' ORDER BY sv.submitted_at DESC LIMIT 100'
    const rows = db.prepare(sql).all(...params).map((r) => ({
      ...r,
      candidate_matches: (() => { try { return JSON.parse(r.candidate_matches_json || '[]') } catch { return [] } })(),
      ai_summary: (() => { try { return JSON.parse(r.ai_summary_json || 'null') } catch { return null } })(),
    }))
    res.json({ verifications: rows })
  })

  app.post('/api/staff/verifications/upload', auth, requirePerm('staff:verify'), (req, res) => {
    staffVideoUpload.single('video')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message })
      if (!req.file) return res.status(400).json({ error: 'Classroom verification video file required' })

      const sessionId = req.body?.session_id ? Number(req.body.session_id) : null
      const subjectId = req.body?.subject_id ? Number(req.body.subject_id) : null
      const classroomLabel = (req.body?.classroom_label || '').trim()
      const durationClient = Number(req.body?.duration_sec || 0)
      const capturedClientAt = req.body?.captured_client_at || null
      const isTest = req.body?.is_test === 'true' || req.body?.is_test === '1' ? 1 : 0

      if (req.file.size < 1024) {
        try { fs.unlinkSync(req.file.path) } catch {}
        return res.status(400).json({ error: 'Video file appears empty or corrupted (< 1 KB)' })
      }

      const maxSeconds = Number(getSetting(db, 'staff_max_video_seconds', '45'))
      if (durationClient > maxSeconds + 5) {
        try { fs.unlinkSync(req.file.path) } catch {}
        return res.status(400).json({ error: `Recording exceeds maximum approved policy length (${maxSeconds}s)` })
      }

      // Compute cryptographic SHA-256 hash on authoritative server storage
      const hash = crypto.createHash('sha256')
      hash.update(fs.readFileSync(req.file.path))
      const sha256Hash = hash.digest('hex')

      // Check for duplicate video upload within same session
      let duplicateOfUid = null
      if (sessionId) {
        const dup = db.prepare('SELECT submission_uid FROM staff_verifications WHERE session_id=? AND sha256_hash=? LIMIT 1')
          .get(sessionId, sha256Hash)
        if (dup) duplicateOfUid = dup.submission_uid
      }

      // Trigger honest AI evidence check (quality, lighting, face visibility, candidate matches)
      await pushTemplatesToAi(db)
      const aiRes = await aiFetch('/internal/analyze-staff-video', {
        method: 'POST',
        body: JSON.stringify({ video_path: req.file.path }),
        timeoutMs: 25000,
      })

      const aiData = aiRes.ok ? aiRes.data : {
        ok: false,
        duration_sec: durationClient,
        quality_status: 'ai_unavailable',
        max_simultaneous_faces: 0,
        candidate_matches: [],
        limitations: ['AI verification server unreachable at upload time; clip preserved for manual staff/reviewer inspection.'],
      }

      if (aiRes.status === 422 && aiData.error) {
        try { fs.unlinkSync(req.file.path) } catch {}
        return res.status(422).json({ error: aiData.error })
      }

      const now = new Date().toISOString()
      const submissionUid = `sv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const me = userName(req.user.id)
      const retentionDays = Math.max(1, Number(getSetting(db, 'staff_video_retention_days', '30')))
      const expiresAt = new Date(Date.now() + retentionDays * 86400 * 1000).toISOString()

      const candidates = Array.isArray(aiData.candidate_matches) ? aiData.candidate_matches : []
      const initialOutcome = duplicateOfUid
        ? 'needs_manual_review'
        : (candidates.length > 0 ? 'ai_assisted_match' : 'needs_manual_review')

      const info = db.prepare(`
        INSERT INTO staff_verifications(
          submission_uid, session_id, subject_id, staff_user_id, staff_name,
          classroom_label, duration_sec, file_size_bytes, mime_type, stored_name,
          original_name, sha256_hash, duplicate_of_uid, device_info_json,
          captured_client_at, submitted_at, processing_status, ai_quality_status,
          detected_faces_count, candidate_matches_json, ai_summary_json, outcome,
          expires_at, is_test
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        submissionUid,
        sessionId,
        subjectId,
        req.user.id,
        me,
        classroomLabel || 'Classroom 101',
        aiData.duration_sec || durationClient || 0,
        req.file.size,
        req.file.mimetype || 'video/mp4',
        req.file.filename,
        req.file.originalname || 'classroom_evidence.mp4',
        sha256Hash,
        duplicateOfUid,
        JSON.stringify({ user_agent: req.headers['user-agent'] || '' }),
        capturedClientAt,
        now,
        aiRes.ok ? 'analyzed' : 'pending_ai',
        aiData.quality_status || 'pending',
        aiData.max_simultaneous_faces || 0,
        JSON.stringify(candidates),
        JSON.stringify(aiData),
        initialOutcome,
        expiresAt,
        isTest
      )

      const svId = info.lastInsertRowid

      // Link open Review Case so admins & reviewers can cross-verify CCTV vs staff video
      const rcInfo = db.prepare(`
        INSERT INTO review_cases(
          case_uid, session_id, case_type, severity, staff_verification_id,
          candidate_rolls_json, confidence, lighting_status, status, created_at, updated_at, is_test
        ) VALUES(?,?,?,?,?,?,?,?,'open',?,?,?)
      `).run(
        `rc-${submissionUid}`,
        sessionId,
        'staff_verification',
        duplicateOfUid ? 'high' : 'low',
        svId,
        JSON.stringify(candidates.map((c) => c.roll)),
        candidates[0]?.best_confidence || 0,
        aiData.lighting_status || 'normal',
        now,
        now,
        isTest
      )

      db.prepare(`
        INSERT INTO review_case_history(
          case_id, action, new_status, reason, actor_id, actor_name, actor_role, metadata_json, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?)
      `).run(
        rcInfo.lastInsertRowid,
        'staff_evidence_submitted',
        'open',
        duplicateOfUid
          ? `Duplicate video hash (${duplicateOfUid}) submitted for manual review`
          : `Staff uploaded ${aiData.duration_sec || durationClient}s verification video (SHA-256 ${sha256Hash.slice(0, 12)}…)`,
        req.user.id,
        me,
        req.user.role,
        JSON.stringify({ sha256: sha256Hash, candidates_found: candidates.length }),
        now
      )

      addAudit(me, `Submitted staff verification evidence ${submissionUid} (SHA-256 ${sha256Hash.slice(0, 12)}…)`)
      broadcast('staff_verification_update', { submissionUid, sessionId, svId })

      const created = db.prepare('SELECT * FROM staff_verifications WHERE id=?').get(svId)
      res.json({
        ok: true,
        verification: {
          ...created,
          candidate_matches: candidates,
          ai_summary: aiData,
        },
        reviewCaseId: rcInfo.lastInsertRowid,
      })
    })
  })

  app.get('/api/staff/verifications/:id/video', streamAuth, (req, res) => {
    const row = db.prepare('SELECT stored_name, mime_type FROM staff_verifications WHERE id=? OR submission_uid=?').get(req.params.id, req.params.id)
    if (!row) return res.status(404).json({ error: 'Verification submission not found' })
    streamVideoWithRange(req, res, path.join(STAFF_VIDEOS_DIR, row.stored_name), row.mime_type || 'video/mp4')
  })

  app.post('/api/staff/verifications/:id/review', auth, requirePerm('staff:review'), (req, res) => {
    const { outcome, reason } = req.body || {}
    const allowedOutcomes = [
      'confirmed_by_staff', 'ai_assisted_match', 'partially_verified',
      'needs_manual_review', 'rejected', 'escalated',
    ]
    if (!allowedOutcomes.includes(outcome)) {
      return res.status(400).json({ error: 'Invalid verification outcome' })
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Verification decision reason is required' })
    }
    const sv = db.prepare('SELECT * FROM staff_verifications WHERE id=?').get(req.params.id)
    if (!sv) return res.status(404).json({ error: 'Verification submission not found' })

    const now = new Date().toISOString()
    const me = userName(req.user.id)
    db.prepare(`
      UPDATE staff_verifications
      SET outcome=?, review_decision=?, decision_reason=?, reviewed_by=?, reviewed_at=?
      WHERE id=?
    `).run(outcome, outcome, String(reason).trim(), me, now, sv.id)

    const linkedCase = db.prepare('SELECT * FROM review_cases WHERE staff_verification_id=?').get(sv.id)
    if (linkedCase) {
      db.prepare('UPDATE review_cases SET status=?, resolution_decision=?, resolution_reason=?, resolved_by=?, resolved_at=?, updated_at=? WHERE id=?')
        .run(outcome === 'escalated' ? 'escalated' : 'confirmed_present', outcome, String(reason).trim(), me, now, now, linkedCase.id)
      db.prepare(`
        INSERT INTO review_case_history(case_id, action, previous_status, new_status, reason, actor_id, actor_name, actor_role, created_at)
        VALUES(?,?,?,?,?,?,?,?,?)
      `).run(linkedCase.id, 'staff_verification_outcome', linkedCase.status, outcome, String(reason).trim(), req.user.id, me, req.user.role, now)
    }

    addAudit(me, `Reviewed staff video ${sv.submission_uid}: ${outcome}`)
    broadcast('staff_verification_update', { submissionUid: sv.submission_uid, outcome })
    res.json({ ok: true })
  })

  // ══════════════════════════════════════════════════════
  // UNIFIED REVIEW QUEUE & INVESTIGATION WORKSPACE
  // ══════════════════════════════════════════════════════
  app.get('/api/review-cases', auth, requirePerm('attendance:view'), (req, res) => {
    const { status, severity, case_type: caseType, session_id: sessionId, search } = req.query
    let sql = `
      SELECT rc.*,
        st.name AS student_name, st.reg_no AS student_reg_no, st.class AS student_class,
        st.dept AS student_dept, st.photo AS student_photo,
        c.name AS camera_name, c.physical_location AS camera_location,
        s.session_name, s.date AS session_date,
        sv.submission_uid AS staff_submission_uid, sv.staff_name AS staff_name, sv.duration_sec AS staff_duration_sec
      FROM review_cases rc
      LEFT JOIN students st ON st.roll = rc.student_roll
      LEFT JOIN cameras c ON c.camera_uid = rc.camera_uid
      LEFT JOIN sessions s ON s.id = rc.session_id
      LEFT JOIN staff_verifications sv ON sv.id = rc.staff_verification_id
      WHERE 1=1
    `
    const params = []
    if (status && status !== 'all') { sql += ' AND rc.status = ?'; params.push(status) }
    if (severity && severity !== 'all') { sql += ' AND rc.severity = ?'; params.push(severity) }
    if (caseType && caseType !== 'all') { sql += ' AND rc.case_type = ?'; params.push(caseType) }
    if (sessionId) { sql += ' AND rc.session_id = ?'; params.push(Number(sessionId)) }
    if (search) {
      sql += ' AND (rc.case_uid LIKE ? OR st.name LIKE ? OR st.reg_no LIKE ? OR c.name LIKE ?)'
      const q = `%${search}%`
      params.push(q, q, q, q)
    }
    sql += ' ORDER BY CASE WHEN rc.status=\'open\' THEN 0 ELSE 1 END, rc.created_at DESC LIMIT 200'
    const cases = db.prepare(sql).all(...params)
    res.json({ cases })
  })

  app.get('/api/review-cases/:id', auth, requirePerm('attendance:view'), (req, res) => {
    const c = db.prepare(`
      SELECT rc.*,
        st.name AS student_name, st.reg_no AS student_reg_no, st.class AS student_class,
        st.dept AS student_dept, st.photo AS student_photo,
        c2.name AS camera_name, c2.physical_location AS camera_location, c2.role AS camera_role,
        b.name AS building_name, r.name AS room_name,
        s.session_name, s.date AS session_date
      FROM review_cases rc
      LEFT JOIN students st ON st.roll = rc.student_roll
      LEFT JOIN cameras c2 ON c2.camera_uid = rc.camera_uid
      LEFT JOIN buildings b ON b.id = c2.building_id
      LEFT JOIN rooms r ON r.id = c2.room_id
      LEFT JOIN sessions s ON s.id = rc.session_id
      WHERE rc.id = ? OR rc.case_uid = ?
    `).get(req.params.id, req.params.id)
    if (!c) return res.status(404).json({ error: 'Review case not found' })

    const history = db.prepare('SELECT * FROM review_case_history WHERE case_id=? ORDER BY id DESC').all(c.id)
    const event = c.event_uid ? db.prepare('SELECT * FROM attendance_events WHERE event_uid=?').get(c.event_uid) : null
    const unknown = c.unknown_uid ? db.prepare('SELECT * FROM unknown_detections WHERE unknown_uid=?').get(c.unknown_uid) : null
    const staffVideo = c.staff_verification_id
      ? db.prepare('SELECT * FROM staff_verifications WHERE id=?').get(c.staff_verification_id)
      : null
    const relatedEvents = c.student_roll && c.session_id
      ? db.prepare('SELECT * FROM attendance_events WHERE session_id=? AND student_roll=? ORDER BY occurred_at DESC LIMIT 20').all(c.session_id, c.student_roll)
      : []

    res.json({ caseItem: c, history, event, unknown, staffVideo, relatedEvents })
  })

  app.post('/api/review-cases/:id/resolve', auth, requirePerm('attendance:review'), (req, res) => {
    const { action, student_roll: correctedRoll, reason } = req.body || {}
    const validActions = [
      'confirm_present', 'confirm_absent', 'reject_candidate',
      'correct_identity', 'request_more_evidence', 'escalate', 'mark_inconclusive',
    ]
    if (!validActions.includes(action)) {
      return res.status(400).json({ error: 'Invalid review resolution action' })
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Explicit audit reason is required for all manual attendance decisions' })
    }

    const rc = db.prepare('SELECT * FROM review_cases WHERE id=?').get(req.params.id)
    if (!rc) return res.status(404).json({ error: 'Review case not found' })

    const statusMap = {
      confirm_present: 'confirmed_present',
      confirm_absent: 'confirmed_absent',
      reject_candidate: 'rejected',
      correct_identity: 'corrected',
      request_more_evidence: 'more_evidence_requested',
      escalate: 'escalated',
      mark_inconclusive: 'inconclusive',
    }
    const newStatus = statusMap[action]
    const now = new Date().toISOString()
    const me = userName(req.user.id)
    const cleanReason = String(reason).trim()

    const tx = db.transaction(() => {
      let targetRoll = rc.student_roll
      if (action === 'correct_identity') {
        if (!correctedRoll) throw new Error('Target student roll is required when correcting identity')
        const st = db.prepare('SELECT roll, name, reg_no FROM students WHERE roll=?').get(Number(correctedRoll))
        if (!st) throw new Error('Target student not found')
        targetRoll = st.roll
      }

      db.prepare(`
        UPDATE review_cases
        SET status=?, student_roll=?, resolution_decision=?, resolution_reason=?, resolved_by=?, resolved_at=?, updated_at=?
        WHERE id=?
      `).run(newStatus, targetRoll || null, action, cleanReason, me, now, now, rc.id)

      // Append immutable history entry
      db.prepare(`
        INSERT INTO review_case_history(
          case_id, action, previous_status, new_status, previous_roll, new_roll,
          reason, actor_id, actor_name, actor_role, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        rc.id, action, rc.status, newStatus, rc.student_roll || null, targetRoll || null,
        cleanReason, req.user.id, me, req.user.role, now
      )

      // Propagate audited decision safely to attendance ledger when applicable
      if (rc.session_id && targetRoll) {
        const st = db.prepare('SELECT roll, name, reg_no FROM students WHERE roll=?').get(targetRoll)
        if (action === 'confirm_present' || action === 'correct_identity') {
          if (rc.unknown_uid) {
            db.prepare(`
              UPDATE unknown_detections
              SET review_status='associated', associated_roll=?, reviewed_by=?, reviewed_at=?, notes=?
              WHERE unknown_uid=?
            `).run(targetRoll, me, now, cleanReason, rc.unknown_uid)
          }
          const occ = db.prepare('SELECT * FROM occupancy_state WHERE session_id=? AND student_roll=?').get(rc.session_id, targetRoll)
          if (!occ) {
            const evUid = `manual-rc-${rc.id}-${Date.now()}`
            db.prepare(`
              INSERT INTO attendance_events(
                event_uid, session_id, student_roll, student_name, reg_no,
                camera_role, camera_uid, event_type, track_id, confidence,
                event_status, reviewed_by, review_notes, occurred_at, is_test
              ) VALUES(?,?,?,?,?,'entry',?,'entry','MANUAL-REV',?, 'reviewed_confirmed',?,?,?,?)
            `).run(evUid, rc.session_id, st.roll, st.name, st.reg_no || '', rc.camera_uid || 'entry', rc.confidence || 0, me, cleanReason, now, rc.is_test ? 1 : 0)
            const evRow = db.prepare('SELECT * FROM attendance_events WHERE event_uid=?').get(evUid)
            applyOccupancyEvent(db, evRow)
          } else {
            db.prepare("UPDATE occupancy_state SET state='inside', needs_review=0, review_reason=?, updated_at=? WHERE session_id=? AND student_roll=?")
              .run(cleanReason, now, rc.session_id, targetRoll)
          }
        } else if (action === 'confirm_absent' || action === 'reject_candidate') {
          if (rc.event_uid) {
            db.prepare("UPDATE attendance_events SET event_status='rejected_manual', reviewed_by=?, review_notes=? WHERE event_uid=?")
              .run(me, cleanReason, rc.event_uid)
          }
          db.prepare("UPDATE occupancy_state SET needs_review=0, review_reason=?, updated_at=? WHERE session_id=? AND student_roll=?")
            .run(`Rejected: ${cleanReason}`, now, rc.session_id, targetRoll)
        }
      }
    })

    try {
      tx()
    } catch (err) {
      return res.status(400).json({ error: err.message })
    }

    addAudit(me, `Resolved review case #${rc.id} (${action}): ${cleanReason}`)
    broadcast('review_case_update', { caseId: rc.id, status: newStatus })
    res.json({ ok: true, status: newStatus })
  })

  // ══════════════════════════════════════════════════════
  // RECORDINGS & EVIDENCE CLIPS
  // ══════════════════════════════════════════════════════
  app.get('/api/recordings', auth, requirePerm('recordings:view'), (req, res) => {
    const { camera_uid: cameraUid, bookmarked } = req.query
    let sql = `
      SELECT rec.*, c.name AS camera_name, c.role AS camera_role, s.session_name
      FROM recordings rec
      LEFT JOIN cameras c ON c.camera_uid = rec.camera_uid
      LEFT JOIN sessions s ON s.id = rec.session_id
      WHERE 1=1
    `
    const params = []
    if (cameraUid && cameraUid !== 'all') { sql += ' AND rec.camera_uid = ?'; params.push(cameraUid) }
    if (bookmarked === 'true') { sql += ' AND rec.bookmarked = 1' }
    sql += ' ORDER BY rec.started_at DESC LIMIT 150'
    res.json({ recordings: db.prepare(sql).all(...params) })
  })

  app.post('/api/cameras/:camUid/capture-clip', auth, requirePerm('cameras:operate'), async (req, res) => {
    const { camUid } = req.params
    const cam = db.prepare('SELECT * FROM cameras WHERE camera_uid=? OR role=?').get(camUid, camUid)
    if (!cam) return res.status(404).json({ error: 'Camera not found' })

    const recUid = `rec-${cam.camera_uid}-${Date.now()}`
    const mp4Name = `${recUid}.mp4`
    const thumbName = `${recUid}.jpg`
    const mp4Path = path.join(RECORDINGS_DIR, mp4Name)
    const thumbPath = path.join(RECORDINGS_DIR, thumbName)

    const r = await aiFetch(`/camera/${encodeURIComponent(cam.camera_uid)}/capture-clip`, {
      method: 'POST',
      body: JSON.stringify({ mp4_path: mp4Path, thumb_path: thumbPath }),
      timeoutMs: 12000,
    })
    if (!r.ok || !r.data?.ok) {
      return res.status(r.status || 409).json({ error: r.data?.error || 'Unable to capture clip (camera offline or no buffered frames)' })
    }

    const sha256Hash = crypto.createHash('sha256').update(fs.readFileSync(mp4Path)).digest('hex')
    const now = new Date().toISOString()
    const retentionDays = Math.max(1, Number(getSetting(db, 'cctv_clip_retention_days', '14')))
    const expiresAt = new Date(Date.now() + retentionDays * 86400 * 1000).toISOString()
    const activeSess = db.prepare("SELECT id FROM sessions WHERE status='active' ORDER BY id DESC LIMIT 1").get()

    const info = db.prepare(`
      INSERT INTO recordings(
        recording_uid, camera_uid, session_id, recording_type, trigger_source,
        stored_name, thumbnail_name, duration_sec, file_size_bytes, sha256_hash,
        started_at, ended_at, bookmarked, bookmark_note, expires_at, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      recUid,
      cam.camera_uid,
      req.body?.session_id || activeSess?.id || null,
      req.body?.recording_type || 'manual_bookmark',
      userName(req.user.id),
      mp4Name,
      fs.existsSync(thumbPath) ? thumbName : null,
      r.data.duration_sec || 0,
      r.data.file_size_bytes || 0,
      sha256Hash,
      now,
      now,
      req.body?.bookmark ? 1 : 0,
      req.body?.note || null,
      expiresAt,
      now
    )
    addAudit(userName(req.user.id), `Captured evidence clip ${recUid} from ${cam.name}`)
    res.json({ ok: true, recording: db.prepare('SELECT * FROM recordings WHERE id=?').get(info.lastInsertRowid) })
  })

  app.get('/api/recordings/:id/media', streamAuth, (req, res) => {
    const rec = db.prepare('SELECT stored_name FROM recordings WHERE id=? OR recording_uid=?').get(req.params.id, req.params.id)
    if (!rec) return res.status(404).json({ error: 'Recording not found' })
    streamVideoWithRange(req, res, path.join(RECORDINGS_DIR, rec.stored_name), 'video/mp4')
  })

  app.get('/api/recordings/:id/thumbnail', streamAuth, (req, res) => {
    const rec = db.prepare('SELECT thumbnail_name FROM recordings WHERE id=? OR recording_uid=?').get(req.params.id, req.params.id)
    if (!rec || !rec.thumbnail_name) return res.status(404).json({ error: 'Thumbnail not available' })
    const p = path.join(RECORDINGS_DIR, rec.thumbnail_name)
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'Thumbnail missing' })
    res.sendFile(p)
  })

  app.patch('/api/recordings/:id/bookmark', auth, requirePerm('recordings:manage'), (req, res) => {
    const { bookmarked, bookmark_note: note } = req.body || {}
    db.prepare('UPDATE recordings SET bookmarked=?, bookmark_note=? WHERE id=?')
      .run(bookmarked ? 1 : 0, note || null, req.params.id)
    res.json({ ok: true })
  })

  app.delete('/api/recordings/:id', auth, requirePerm('recordings:manage'), (req, res) => {
    const rec = db.prepare('SELECT * FROM recordings WHERE id=?').get(req.params.id)
    if (!rec) return res.status(404).json({ error: 'Recording not found' })
    if (rec.stored_name) try { fs.unlinkSync(path.join(RECORDINGS_DIR, rec.stored_name)) } catch {}
    if (rec.thumbnail_name) try { fs.unlinkSync(path.join(RECORDINGS_DIR, rec.thumbnail_name)) } catch {}
    db.prepare('DELETE FROM recordings WHERE id=?').run(rec.id)
    addAudit(userName(req.user.id), `Deleted recording ${rec.recording_uid}`)
    res.json({ ok: true })
  })

  // ══════════════════════════════════════════════════════
  // USERS & RBAC, RETENTION, INFRASTRUCTURE, NOTIFICATIONS
  // ══════════════════════════════════════════════════════
  app.get('/api/users', auth, requirePerm('users:manage'), (req, res) => {
    const users = db.prepare('SELECT id, email, name, role, department, phone, status, last_login_at FROM users ORDER BY id ASC').all()
    res.json({
      users: users.map((u) => ({ ...u, permissions: getRolePermissions(u.role) })),
      availableRoles: VALID_ROLES,
    })
  })

  app.post('/api/users', auth, requirePerm('users:manage'), (req, res) => {
    const { email, password, name, role, department = 'CSE', phone = '' } = req.body || {}
    if (!email || !password || !name || !VALID_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Valid email, password, name, and role are required' })
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' })
    }
    try {
      const info = db.prepare('INSERT INTO users(email,password,name,role,department,phone,status) VALUES(?,?,?,?,?,?,?)')
        .run(String(email).trim().toLowerCase(), bcrypt.hashSync(password, 10), String(name).trim(), role, department, phone, 'active')
      addAudit(userName(req.user.id), `Created user ${email} (${role})`)
      res.json({ ok: true, id: info.lastInsertRowid })
    } catch {
      res.status(409).json({ error: 'User email already exists' })
    }
  })

  app.patch('/api/users/:id', auth, requirePerm('users:manage'), (req, res) => {
    const { name, role, department, status, password } = req.body || {}
    const existing = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id)
    if (!existing) return res.status(404).json({ error: 'User not found' })
    if (role && !VALID_ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' })
    db.prepare(`
      UPDATE users SET name=?, role=?, department=?, status=?, password=? WHERE id=?
    `).run(
      name || existing.name,
      role || existing.role,
      department || existing.department,
      status || existing.status,
      password ? bcrypt.hashSync(password, 10) : existing.password,
      existing.id
    )
    addAudit(userName(req.user.id), `Updated user ${existing.email} (${role || existing.role})`)
    res.json({ ok: true })
  })

  app.delete('/api/users/:id', auth, requirePerm('users:manage'), (req, res) => {
    if (Number(req.params.id) === Number(req.user.id)) {
      return res.status(409).json({ error: 'Cannot delete the currently logged-in administrator account' })
    }
    db.prepare('DELETE FROM users WHERE id=?').run(req.params.id)
    res.json({ ok: true })
  })

  app.get('/api/retention-policies', auth, (req, res) => {
    const policies = db.prepare('SELECT * FROM retention_policies ORDER BY policy_key ASC').all()
    res.json({ policies })
  })

  app.put('/api/retention-policies/:key', auth, requirePerm('settings:manage'), (req, res) => {
    const { retention_days: days, auto_delete: autoDel } = req.body || {}
    const p = db.prepare('SELECT * FROM retention_policies WHERE policy_key=?').get(req.params.key)
    if (!p) return res.status(404).json({ error: 'Policy not found' })
    const now = new Date().toISOString()
    const me = userName(req.user.id)
    db.prepare('UPDATE retention_policies SET retention_days=?, auto_delete=?, updated_by=?, updated_at=? WHERE policy_key=?')
      .run(Math.max(1, Number(days || p.retention_days)), autoDel === false ? 0 : 1, me, now, p.policy_key)
    addAudit(me, `Updated retention policy ${p.policy_key} -> ${days} days`)
    res.json({ ok: true })
  })

  app.post('/api/retention-policies/purge', auth, requirePerm('settings:manage'), (req, res) => {
    const removed = purgeExpiredUnknowns(db)
    addAudit(userName(req.user.id), `Executed retention purge (${removed} expired items cleared)`)
    res.json({ ok: true, removed })
  })

  app.get('/api/infrastructure', auth, requirePerm('health:view'), async (req, res) => {
    const r = await aiFetch('/infrastructure', { method: 'GET', timeoutMs: 4000 })
    const storageBytes = [UNKNOWNS_DIR, STAFF_VIDEOS_DIR, RECORDINGS_DIR].reduce((acc, dir) => {
      try {
        return acc + fs.readdirSync(dir).reduce((s, f) => s + (fs.statSync(path.join(dir, f)).size || 0), 0)
      } catch {
        return acc
      }
    }, 0)
    res.json({
      aiOnline: r.ok,
      infrastructure: r.ok ? r.data : null,
      storage: {
        media_mb: Number((storageBytes / (1024 * 1024)).toFixed(2)),
        recordings_count: db.prepare('SELECT COUNT(*) c FROM recordings').get().c,
        staff_videos_count: db.prepare('SELECT COUNT(*) c FROM staff_verifications').get().c,
        unknown_thumbs_dir: UNKNOWNS_DIR,
      },
    })
  })

  app.get('/api/cameras/:camUid/health-history', auth, requirePerm('cameras:view'), (req, res) => {
    const { camUid } = req.params
    const logs = db.prepare(`
      SELECT id, camera_role, status, fps, latency_ms, error_message, recorded_at
      FROM camera_health_logs
      WHERE camera_role = ?
      ORDER BY recorded_at DESC
      LIMIT 60
    `).all(camUid)
    const checks = logs.length
    const healthyChecks = logs.filter((l) => l.status === 'healthy' || l.status === 'connected').length
    const avgLatencyMs = checks > 0
      ? Number((logs.reduce((s, l) => s + Number(l.latency_ms || 0), 0) / checks).toFixed(1))
      : 0
    const uptimePct = checks > 0 ? Math.round((healthyChecks / checks) * 100) : null
    const lastHealthy = logs.find((l) => l.status === 'healthy' || l.status === 'connected') || null
    res.json({
      camera_uid: camUid,
      checks,
      healthyChecks,
      uptimePct,
      avgLatencyMs,
      lastHealthyAt: lastHealthy?.recorded_at || null,
      logs,
    })
  })

  app.post('/api/cameras/bulk-action', auth, async (req, res) => {
    const { action, camera_uids: camUids, group_id: groupId } = req.body || {}
    if (!Array.isArray(camUids) || camUids.length === 0) {
      return res.status(400).json({ error: 'Select at least one camera' })
    }
    const cleanUids = [...new Set(camUids.map((u) => String(u).trim()).filter(Boolean))]
    const me = userName(req.user.id)

    if (['enable', 'disable'].includes(action)) {
      if (!hasPermission(req.user.role, 'cameras:manage')) {
        return res.status(403).json({ error: 'Permission denied (cameras:manage required)' })
      }
      const nextEnabled = action === 'enable' ? 1 : 0
      const now = new Date().toISOString()
      db.transaction(() => {
        const updCam = db.prepare('UPDATE cameras SET enabled=?, updated_at=?, updated_by=? WHERE camera_uid=?')
        const updCfg = db.prepare('UPDATE camera_configs SET enabled=?, updated_at=?, updated_by=? WHERE role=?')
        for (const uid of cleanUids) {
          updCam.run(nextEnabled, now, me, uid)
          if (['entry', 'exit'].includes(uid)) updCfg.run(nextEnabled, now, me, uid)
        }
      })()
      await pushAllCamerasToAi(db)
      addAudit(me, `Bulk ${action}d ${cleanUids.length} camera(s): ${cleanUids.join(', ')}`)
      broadcast('camera_update', { bulk: action, cameraUids: cleanUids })
      return res.json({ ok: true, count: cleanUids.length })
    }

    if (action === 'add_to_group') {
      if (!hasPermission(req.user.role, 'cameras:manage')) {
        return res.status(403).json({ error: 'Permission denied (cameras:manage required)' })
      }
      if (!groupId) return res.status(400).json({ error: 'Target group_id is required' })
      const grp = db.prepare('SELECT id, name FROM camera_groups WHERE id=?').get(Number(groupId))
      if (!grp) return res.status(404).json({ error: 'Camera group not found' })
      db.transaction(() => {
        const ins = db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(?,?,99)')
        for (const uid of cleanUids) ins.run(grp.id, uid)
      })()
      addAudit(me, `Added ${cleanUids.length} camera(s) to group "${grp.name}"`)
      return res.json({ ok: true, count: cleanUids.length, groupName: grp.name })
    }

    if (action === 'test_connection') {
      if (!hasPermission(req.user.role, 'cameras:operate') && !hasPermission(req.user.role, 'cameras:view')) {
        return res.status(403).json({ error: 'Permission denied' })
      }
      const results = []
      for (const uid of cleanUids.slice(0, 10)) {
        const r = await aiFetch(`/camera/${encodeURIComponent(uid)}/diagnostics`, {
          method: 'POST',
          body: JSON.stringify({ scope: 'network' }),
          timeoutMs: 8000,
        })
        results.push({
          camera_uid: uid,
          ok: Boolean(r.ok && r.data?.overall_status === 'healthy'),
          state: r.data?.overall_state || (r.ok ? 'checked' : 'ai_offline'),
        })
      }
      return res.json({ ok: true, results })
    }

    return res.status(400).json({ error: 'Unsupported bulk action' })
  })

  app.get('/api/notifications', auth, async (req, res) => {
    const dbRows = db.prepare('SELECT * FROM notifications WHERE read_flag=0 ORDER BY id DESC LIMIT 20').all()
    const alerts = []
    const now = new Date().toISOString()

    // Deduplicated live operational alerts from real backend/database state
    const aiRes = await aiFetch('/status', { method: 'GET', timeoutMs: 1800 })
    const edgeFresh = Date.now() - (app.locals.edgeState?.updatedAt || 0) < 15000 && app.locals.edgeState?.aiData
    const effectiveAi = aiRes.ok ? aiRes.data : (edgeFresh ? app.locals.edgeState.aiData : null)
    if (!effectiveAi) {
      alerts.push({
        id: -100,
        entity_uid: 'ai-offline',
        severity: 'error',
        title: 'AI Service Unavailable',
        message: 'Python AI recognition engine (port 5050) is not responding.',
        link_page: 'System Health',
        created_at: now,
      })
    } else {
      const cams = db.prepare('SELECT camera_uid, name, role, enabled FROM cameras WHERE enabled=1').all()
      const liveCams = effectiveAi.cameras || {}
      for (const c of cams) {
        const st = liveCams[c.camera_uid]?.status || 'disconnected'
        if (['error', 'stream_unstable', 'network_unreachable', 'authentication_failed', 'decoder_unavailable'].includes(st)) {
          alerts.push({
            id: -200 - c.camera_uid.length,
            entity_uid: `cam-err-${c.camera_uid}`,
            severity: 'error',
            title: `Camera Issue: ${c.name}`,
            message: `${c.name} (${c.role.toUpperCase()}) reported state "${st.replaceAll('_', ' ')}".`,
            link_page: 'Camera Management',
            created_at: now,
          })
        }
      }
    }

    const openReviews = db.prepare("SELECT COUNT(*) c FROM review_cases WHERE status IN ('open','in_review','escalated')").get().c
    if (openReviews > 0) {
      alerts.push({
        id: -300,
        entity_uid: 'pending-reviews',
        severity: 'warn',
        title: `${openReviews} Attendance Review(s) Pending`,
        message: 'Open review cases require human verification in the Investigation Workspace.',
        link_page: 'Review Queue',
        created_at: now,
      })
    }

    const recentStaff = db.prepare("SELECT COUNT(*) c FROM staff_verifications WHERE processing_status='analyzed' AND review_decision IS NULL").get().c
    if (recentStaff > 0) {
      alerts.push({
        id: -400,
        entity_uid: 'pending-staff-verify',
        severity: 'info',
        title: `${recentStaff} Staff Video Submission(s) Awaiting Review`,
        message: 'Mobile faculty classroom evidence is ready for verification.',
        link_page: 'Staff Verification',
        created_at: now,
      })
    }

    const seen = new Set(alerts.map((a) => a.entity_uid))
    const merged = [...alerts]
    for (const r of dbRows) {
      if (!r.entity_uid || !seen.has(r.entity_uid)) {
        merged.push(r)
        if (r.entity_uid) seen.add(r.entity_uid)
      }
    }

    res.json({ notifications: merged, openReviewCount: openReviews, unreadCount: merged.length })
  })

  app.post('/api/notifications/read-all', auth, (req, res) => {
    db.prepare('UPDATE notifications SET read_flag=1 WHERE read_flag=0').run()
    res.json({ ok: true })
  })

  app.post('/api/system/reset-operational-data', auth, requirePerm('settings:manage'), async (req, res) => {
    const me = userName(req.user.id)
    const summary = resetOperationalData(db, me)
    await aiFetch('/internal/reset-trackers', { method: 'POST', timeoutMs: 2500 })
    broadcast('attendance_update', { kind: 'operational_reset', by: me })
    broadcast('session_update', { status: 'reset' })
    broadcast('review_case_update', { status: 'reset' })
    res.json(summary)
  })
}

module.exports = {
  VALID_ROLES,
  normalizeRole,
  getRolePermissions,
  hasPermission,
  registerVmsRoutes,
}
