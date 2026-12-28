const fs = require('fs')
const path = require('path')
const { applyOccupancyEvent } = require('./db')

const UPLOADS_BASE = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'uploads') : path.join(__dirname, 'uploads')
const PHOTOS_DIR = path.join(UPLOADS_BASE, 'photos')
const TEST_VIDEOS_DIR = path.join(UPLOADS_BASE, 'test_videos')
const UNKNOWNS_DIR = path.join(UPLOADS_BASE, 'unknowns')
const STAFF_VIDEOS_DIR = path.join(UPLOADS_BASE, 'staff_videos')
const RECORDINGS_DIR = path.join(UPLOADS_BASE, 'recordings')
fs.mkdirSync(PHOTOS_DIR, { recursive: true })
fs.mkdirSync(TEST_VIDEOS_DIR, { recursive: true })
fs.mkdirSync(UNKNOWNS_DIR, { recursive: true })
fs.mkdirSync(STAFF_VIDEOS_DIR, { recursive: true })
fs.mkdirSync(RECORDINGS_DIR, { recursive: true })

function getSetting(db, key, fallback) {
  const r = db.prepare('SELECT value FROM system_settings WHERE key=?').get(key)
  return r ? r.value : fallback
}

function addSystemLog(db, level, component, message, details = null) {
  try {
    db.prepare('INSERT INTO system_logs(level, component, message, details_json, created_at) VALUES(?,?,?,?,?)')
      .run(level, component, message, details ? JSON.stringify(details) : null, new Date().toISOString())
  } catch {
    // Never crash on log write
  }
}

function getSessionOccupancySummary(db, sessionId) {
  const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId)
  if (!sess) return null

  const totalRegistered = db.prepare(
    'SELECT COUNT(*) c FROM students WHERE active=1 AND (class=? OR ? IS NULL)'
  ).get(sess.class, sess.class).c

  const occRows = db.prepare('SELECT state, needs_review, entry_count FROM occupancy_state WHERE session_id=?').all(sessionId)
  const registeredInside = occRows.filter((r) => r.state === 'inside').length
  const exitedCount = occRows.filter((r) => r.state === 'exited').length
  const uncertainCount = occRows.filter((r) => r.state === 'uncertain' || r.needs_review === 1).length
  const attendedStudents = occRows.filter((r) => (r.entry_count || 0) > 0).length

  const totalEntries = db.prepare(
    "SELECT COUNT(*) c FROM attendance_events WHERE session_id=? AND camera_role='entry'"
  ).get(sessionId).c
  const totalExits = db.prepare(
    "SELECT COUNT(*) c FROM attendance_events WHERE session_id=? AND camera_role='exit'"
  ).get(sessionId).c

  const unknownEntryTracks = db.prepare(
    "SELECT COUNT(*) c FROM unknown_detections WHERE session_id=? AND camera_role='entry' AND review_status != 'dismissed'"
  ).get(sessionId).c
  const unknownExitTracks = db.prepare(
    "SELECT COUNT(*) c FROM unknown_detections WHERE session_id=? AND camera_role='exit' AND review_status != 'dismissed'"
  ).get(sessionId).c
  const unreviewedUnknowns = db.prepare(
    "SELECT COUNT(*) c FROM unknown_detections WHERE session_id=? AND review_status = 'unreviewed'"
  ).get(sessionId).c

  // Honest estimate of unknown individuals currently inside (clamped >= 0)
  const unknownInsideEstimate = Math.max(0, unknownEntryTracks - unknownExitTracks)
  const attendancePct = totalRegistered > 0 ? Math.round((attendedStudents / totalRegistered) * 100) : 0

  return {
    sessionId,
    totalRegistered,
    attendedStudents,
    registeredInside,
    exitedCount,
    uncertainCount,
    totalEntries,
    totalExits,
    unknownEntryTracks,
    unknownExitTracks,
    unknownUniqueTracks: unknownEntryTracks + unknownExitTracks,
    unknownInsideEstimate,
    unreviewedUnknowns,
    currentlyInsideTotalEstimate: registeredInside + unknownInsideEstimate,
    attendancePct,
  }
}

function processIncomingEvent(db, payload) {
  const {
    event_uid: eventUid,
    session_id: explicitSessionId,
    camera_uid: cameraUidRaw,
    camera_role: cameraRole,
    event_type: eventType,
    is_unknown: isUnknown,
    unknown_action: unknownAction,
    roll,
    name,
    reg_no: regNo,
    track_id: trackId,
    confidence,
    detection_confidence: detConfidence,
    observation_count: observationCount,
    lighting_status: lightingStatus,
    face_quality: faceQuality,
    liveness_flag: livenessFlag,
    thumbnail_b64: thumbnailB64,
    occurred_at: occurredAtRaw,
    is_test: isTestRaw,
  } = payload

  const isTest = isTestRaw ? 1 : 0
  const cameraUid = cameraUidRaw || cameraRole || 'entry'

  // Enforce strict doorway camera role invariant (allow spoof_alert safety events on any camera)
  const allowedRoles = ['entry', 'exit', 'classroom', 'corridor', 'laboratory', 'library', 'common_area', 'parking', 'other']
  if (!allowedRoles.includes(cameraRole)) {
    return { ok: false, status: 400, error: 'camera_role is invalid' }
  }
  if (cameraRole === 'entry' && eventType && eventType !== 'entry' && eventType !== 'spoof_alert') {
    addSystemLog(db, 'warn', 'attendance', `Rejected mismatched event_type=${eventType} from camera_role=${cameraRole}`)
    return { ok: false, status: 400, error: `Camera role ${cameraRole} cannot emit ${eventType} event` }
  }
  if (cameraRole === 'exit' && eventType && eventType !== 'exit' && eventType !== 'spoof_alert') {
    addSystemLog(db, 'warn', 'attendance', `Rejected mismatched event_type=${eventType} from camera_role=${cameraRole}`)
    return { ok: false, status: 400, error: `Camera role ${cameraRole} cannot emit ${eventType} event` }
  }
  if (!['entry', 'exit'].includes(cameraRole) && eventType && ['entry', 'exit'].includes(eventType)) {
    return { ok: false, status: 400, error: `Non-doorway camera (${cameraRole}) cannot emit ${eventType} attendance events` }
  }

  // Locate target active session routed strictly by camera -> room_id (supporting concurrent classrooms)
  let sess = null
  if (explicitSessionId) {
    sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(explicitSessionId)
  } else {
    let camRoomId = null
    try {
      const camRow = db.prepare(`
        SELECT room_id FROM cameras
        WHERE camera_uid=? OR role=?
        ORDER BY CASE WHEN camera_uid=? THEN 0 ELSE 1 END LIMIT 1
      `).get(cameraUid, cameraRole, cameraUid)
      camRoomId = camRow ? camRow.room_id : null
    } catch {
      camRoomId = null
    }

    if (camRoomId) {
      sess = db.prepare(
        "SELECT * FROM sessions WHERE status='active' AND COALESCE(is_test_session, 0)=? AND room_id=? ORDER BY id DESC LIMIT 1"
      ).get(isTest, camRoomId)
      if (!sess && Number(camRoomId) === 1) {
        // Legacy sessions created without room_id route cleanly to default Room 1
        sess = db.prepare(
          "SELECT * FROM sessions WHERE status='active' AND COALESCE(is_test_session, 0)=? AND room_id IS NULL ORDER BY id DESC LIMIT 1"
        ).get(isTest)
      }
      if (!sess) {
        return {
          ok: false,
          status: 409,
          ignored: true,
          reason: 'no_active_session_for_room',
          error: `No active attendance session assigned to camera room #${camRoomId}`,
        }
      }
    } else {
      sess = db.prepare(
        "SELECT * FROM sessions WHERE status='active' AND COALESCE(is_test_session, 0)=? ORDER BY id DESC LIMIT 1"
      ).get(isTest)
    }
  }

  if (!sess || sess.status !== 'active') {
    return { ok: false, status: 409, ignored: true, reason: 'no_active_session', error: 'No active attendance session' }
  }
  if (Boolean(sess.is_test_session) !== Boolean(isTest)) {
    return { ok: false, status: 409, ignored: true, reason: 'test_session_isolation', error: 'Cannot mix test and real attendance sessions' }
  }

  const occurredAt = occurredAtRaw || new Date().toISOString()

  // Handle unknown person track event (deduplicated by track_id)
  if (isUnknown || !roll) {
    const uid = eventUid || `unk-${sess.id}-${cameraRole}-${trackId || Date.now()}`
    const retentionDays = Math.max(1, Number(getSetting(db, 'unknown_retention_days', '7')))
    const storeThumbs = getSetting(db, 'store_unknown_thumbnails', 'false') === 'true'
    const expiresAt = new Date(Date.now() + retentionDays * 86400 * 1000).toISOString()

    const existing = db.prepare(
      'SELECT * FROM unknown_detections WHERE session_id=? AND camera_role=? AND track_id=?'
    ).get(sess.id, cameraRole, trackId || uid)

    if (existing || unknownAction === 'update') {
      if (existing) {
        db.prepare(`
          UPDATE unknown_detections
          SET last_seen_at = ?,
              observation_count = MAX(observation_count, ?),
              best_confidence = MAX(best_confidence, ?),
              detection_confidence = MAX(detection_confidence, ?),
              lighting_status = COALESCE(?, lighting_status)
          WHERE id = ?
        `).run(
          occurredAt,
          observationCount || existing.observation_count + 1,
          confidence || 0,
          detConfidence || 0,
          lightingStatus || 'normal',
          existing.id
        )
        const updated = db.prepare('SELECT * FROM unknown_detections WHERE id=?').get(existing.id)
        return {
          ok: true,
          kind: 'unknown_update',
          sessionId: sess.id,
          unknown: updated,
          summary: getSessionOccupancySummary(db, sess.id),
        }
      }
    }

    let thumbFilename = null
    if (storeThumbs && thumbnailB64) {
      try {
        thumbFilename = `${uid.replace(/[^a-zA-Z0-9_-]/g, '_')}.jpg`
        fs.writeFileSync(path.join(UNKNOWNS_DIR, thumbFilename), Buffer.from(thumbnailB64, 'base64'))
      } catch {
        thumbFilename = null
      }
    }

    try {
      const info = db.prepare(`
        INSERT INTO unknown_detections(
          unknown_uid, session_id, camera_role, camera_uid, track_id,
          first_seen_at, last_seen_at, observation_count,
          best_confidence, detection_confidence, lighting_status,
          review_status, thumbnail_path, is_test, expires_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'unreviewed',?,?,?)
      `).run(
        uid,
        sess.id,
        cameraRole,
        cameraUid,
        trackId || uid,
        occurredAt,
        occurredAt,
        observationCount || 1,
        confidence || 0,
        detConfidence || 0,
        lightingStatus || 'normal',
        thumbFilename,
        isTest,
        expiresAt
      )
      const created = db.prepare('SELECT * FROM unknown_detections WHERE id=?').get(info.lastInsertRowid)
      // Also enqueue a corresponding review case for unknown person triage
      try {
        db.prepare(`
          INSERT OR IGNORE INTO review_cases(
            case_uid, session_id, case_type, severity, camera_uid, unknown_uid,
            confidence, lighting_status, snapshot_path, status, created_at, updated_at, is_test
          ) VALUES(?,?,?,?,?,?,?,?,?,'open',?,?,?)
        `).run(
          `rc-unk-${uid}`,
          sess.id,
          'unknown_person',
          'medium',
          cameraUid,
          uid,
          confidence || 0,
          lightingStatus || 'normal',
          thumbFilename ? `/api/unknowns/${created.id}/thumbnail` : null,
          occurredAt,
          occurredAt,
          isTest
        )
      } catch {
        // Non-fatal review case sync
      }
      return {
        ok: true,
        kind: 'unknown_created',
        sessionId: sess.id,
        unknown: created,
        summary: getSessionOccupancySummary(db, sess.id),
      }
    } catch {
      return { ok: true, kind: 'duplicate_ignored', sessionId: sess.id }
    }
  }

  // Handle blocked static-photo/screen spoof attempts BEFORE modifying attendance occupancy
  if (eventType === 'spoof_alert' || livenessFlag === 'spoof_suspected') {
    const uid = eventUid || `spoof-${sess.id}-${cameraUid}-${trackId || Date.now()}`
    const candidatePhoto = roll ? db.prepare('SELECT photo FROM students WHERE roll=?').get(roll)?.photo || null : null
    try {
      db.prepare(`
        INSERT OR IGNORE INTO review_cases(
          case_uid, session_id, case_type, severity, camera_uid, event_uid,
          student_roll, confidence, face_quality, lighting_status, reference_photo,
          status, created_at, updated_at, is_test
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?)
      `).run(
        `rc-spoof-${uid}`,
        sess.id,
        'spoof_alert',
        'high',
        cameraUid,
        uid,
        roll || null,
        confidence || 0,
        faceQuality || 0,
        lightingStatus || 'normal',
        candidatePhoto,
        occurredAt,
        occurredAt,
        isTest
      )
      addSystemLog(db, 'warn', 'anti_spoof', `Blocked static spoof attempt on ${cameraUid} for Roll ${roll || 'unknown'} (session #${sess.id})`)
    } catch {
      // Non-fatal
    }
    return {
      ok: true,
      kind: 'spoof_blocked',
      sessionId: sess.id,
      summary: getSessionOccupancySummary(db, sess.id),
    }
  }

  // Handle registered student entry/exit event
  const student = db.prepare('SELECT roll, name, reg_no, active FROM students WHERE roll=?').get(roll)
  if (!student || student.active === 0) {
    return { ok: false, status: 404, error: 'Student not found or inactive' }
  }

  // General non-doorway camera observation (corridor/classroom/lab) -> log without altering entry/exit ledger
  if (!['entry', 'exit'].includes(cameraRole)) {
    const uid = eventUid || `obs-${sess.id}-${cameraUid}-${roll}-${Date.now()}`
    db.prepare(`
      INSERT OR IGNORE INTO attendance_events(
        event_uid, session_id, student_roll, student_name, reg_no,
        camera_role, camera_uid, event_type, track_id, confidence, face_quality,
        lighting_status, liveness_flag, event_status, occurred_at, is_test
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      uid, sess.id, roll, student.name || name, student.reg_no || regNo || '',
      cameraRole, cameraUid, 'observation', trackId || null, confidence || 0,
      faceQuality || 0, lightingStatus || 'normal', livenessFlag || 'unavailable',
      'confirmed', occurredAt, isTest
    )
    const createdEvent = db.prepare('SELECT * FROM attendance_events WHERE event_uid=?').get(uid)
    return {
      ok: true,
      kind: 'camera_observation',
      sessionId: sess.id,
      event: createdEvent,
      occupancy: null,
      summary: getSessionOccupancySummary(db, sess.id),
    }
  }

  const uid = eventUid || `ev-${sess.id}-${cameraRole}-${roll}-${Date.now()}`
  const cooldownSeconds = Math.max(2, Number(getSetting(db, 'event_cooldown_seconds', '20')))

  const txResult = db.transaction(() => {
    const dupUid = db.prepare('SELECT id FROM attendance_events WHERE event_uid=?').get(uid)
    if (dupUid) {
      return { duplicate: true, reason: 'duplicate_event_uid' }
    }

    // Server-side cooldown check against recent event for same student + camera_role
    const lastSameCam = db.prepare(`
      SELECT occurred_at FROM attendance_events
      WHERE session_id=? AND student_roll=? AND camera_role=? AND event_status != 'duplicate_suppressed'
      ORDER BY id DESC LIMIT 1
    `).get(sess.id, roll, cameraRole)

    if (lastSameCam) {
      const deltaS = (new Date(occurredAt).getTime() - new Date(lastSameCam.occurred_at).getTime()) / 1000
      if (deltaS >= 0 && deltaS < cooldownSeconds) {
        return { duplicate: true, reason: 'cooldown_suppressed' }
      }
    }

    const eventStatus =
      livenessFlag === 'suspicious_static_review' || lightingStatus === 'low_light'
        ? 'needs_review'
        : 'confirmed'

    const ins = db.prepare(`
      INSERT INTO attendance_events(
        event_uid, session_id, student_roll, student_name, reg_no,
        camera_role, camera_uid, event_type, track_id, confidence, face_quality,
        lighting_status, liveness_flag, event_status, occurred_at, is_test
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      uid,
      sess.id,
      roll,
      student.name || name,
      student.reg_no || regNo || '',
      cameraRole,
      cameraUid,
      cameraRole,
      trackId || null,
      confidence || 0,
      faceQuality || 0,
      lightingStatus || 'normal',
      livenessFlag || 'unavailable',
      eventStatus,
      occurredAt,
      isTest
    )

    const createdEvent = db.prepare('SELECT * FROM attendance_events WHERE id=?').get(ins.lastInsertRowid)
    const occ = applyOccupancyEvent(db, createdEvent)

    if (eventStatus === 'needs_review' || (occ && occ.needs_review === 1)) {
      const caseType = livenessFlag === 'suspicious_static_review'
        ? 'static_spoof_flag'
        : (occ && occ.needs_review === 1 ? 'entry_exit_inconsistency' : 'uncertain_recognition')
      try {
        db.prepare(`
          INSERT OR IGNORE INTO review_cases(
            case_uid, session_id, case_type, severity, camera_uid, event_uid,
            student_roll, confidence, face_quality, lighting_status, reference_photo,
            status, created_at, updated_at, is_test
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?)
        `).run(
          `rc-ev-${uid}`,
          sess.id,
          caseType,
          livenessFlag === 'suspicious_static_review' ? 'high' : 'medium',
          cameraUid,
          uid,
          roll,
          confidence || 0,
          faceQuality || 0,
          lightingStatus || 'normal',
          db.prepare('SELECT photo FROM students WHERE roll=?').get(roll)?.photo || null,
          occurredAt,
          occurredAt,
          isTest
        )
      } catch {
        // Non-fatal
      }
    }

    // Keep legacy live_events / candidates synchronized for non-test sessions
    if (!isTest) {
      try {
        db.prepare('INSERT INTO live_events(session_id,roll,name,reg_no,event_type,confidence,detected_at,is_unknown) VALUES(?,?,?,?,?,?,?,0)')
          .run(sess.id, roll, student.name, student.reg_no || '', cameraRole, confidence || 0, occurredAt)
        if (cameraRole === 'entry') {
          db.prepare('INSERT OR IGNORE INTO candidates(session_id,source,roll,result,confidence,ts) VALUES(?,?,?,?,?,?)')
            .run(sess.id, 'cctv', roll, 'Identified', Math.round(confidence || 0), occurredAt)
        }
      } catch {
        // Non-fatal legacy sync
      }
    }

    return { duplicate: false, event: createdEvent, occupancy: occ }
  })()

  if (txResult.duplicate) {
    return { ok: true, kind: 'duplicate_suppressed', reason: txResult.reason, sessionId: sess.id }
  }

  return {
    ok: true,
    kind: 'attendance_event',
    sessionId: sess.id,
    event: txResult.event,
    occupancy: txResult.occupancy,
    summary: getSessionOccupancySummary(db, sess.id),
  }
}

function purgeExpiredUnknowns(db) {
  const now = new Date().toISOString()
  const expired = db.prepare('SELECT id, thumbnail_path FROM unknown_detections WHERE expires_at IS NOT NULL AND expires_at < ?').all(now)
  if (!expired.length) return 0
  for (const row of expired) {
    if (row.thumbnail_path) {
      try {
        fs.unlinkSync(path.join(UNKNOWNS_DIR, row.thumbnail_path))
      } catch {
        // Ignore missing file
      }
    }
  }
  const res = db.prepare('DELETE FROM unknown_detections WHERE expires_at IS NOT NULL AND expires_at < ?').run(now)

  // Also enforce retention on staff videos and CCTV recordings when expired
  try {
    const expStaff = db.prepare('SELECT id, stored_name FROM staff_verifications WHERE expires_at IS NOT NULL AND expires_at < ?').all(now)
    for (const r of expStaff) {
      if (r.stored_name) {
        try { fs.unlinkSync(path.join(STAFF_VIDEOS_DIR, r.stored_name)) } catch {}
      }
    }
    db.prepare('DELETE FROM staff_verifications WHERE expires_at IS NOT NULL AND expires_at < ?').run(now)

    const expRec = db.prepare('SELECT id, stored_name, thumbnail_name FROM recordings WHERE expires_at IS NOT NULL AND expires_at < ? AND bookmarked=0').all(now)
    for (const r of expRec) {
      if (r.stored_name) {
        try { fs.unlinkSync(path.join(RECORDINGS_DIR, r.stored_name)) } catch {}
      }
      if (r.thumbnail_name) {
        try { fs.unlinkSync(path.join(RECORDINGS_DIR, r.thumbnail_name)) } catch {}
      }
    }
    db.prepare('DELETE FROM recordings WHERE expires_at IS NOT NULL AND expires_at < ? AND bookmarked=0').run(now)
  } catch {
    // Tables might not exist during pre-migration unit tests
  }

  return res.changes || 0
}

function resetOperationalData(db, actorName = 'Administrator') {
  const transientTables = [
    'attendance_events',
    'occupancy_state',
    'unknown_detections',
    'live_events',
    'candidates',
    'decisions',
    'records',
    'evidence',
    'review_case_history',
    'review_cases',
    'staff_verifications',
    'recordings',
    'sessions',
    'camera_health_logs',
    'system_logs',
    'notifications',
  ]

  const cleared = {}
  db.transaction(() => {
    for (const tbl of transientTables) {
      try {
        const res = db.prepare(`DELETE FROM ${tbl}`).run()
        cleared[tbl] = res.changes || 0
      } catch {
        // Ignore if table doesn't exist in older test DBs
      }
    }
    try {
      db.prepare('INSERT INTO audit(at,who,action) VALUES(?,?,?)').run(
        new Date().toISOString(),
        actorName,
        'Reset operational attendance, session, unknown, review & recording data (preserved student registry & biometrics)'
      )
    } catch {}
  })()

  // Remove transient media files (never touches PHOTOS_DIR containing student profile photos!)
  let filesRemoved = 0
  for (const dir of [UNKNOWNS_DIR, STAFF_VIDEOS_DIR, RECORDINGS_DIR, TEST_VIDEOS_DIR]) {
    try {
      for (const f of fs.readdirSync(dir)) {
        try {
          fs.unlinkSync(path.join(dir, f))
          filesRemoved++
        } catch {}
      }
    } catch {}
  }

  const preserved = {
    students: db.prepare('SELECT COUNT(*) c FROM students').get().c,
    biometric_templates: db.prepare('SELECT COUNT(*) c FROM biometric_templates').get().c,
    subjects: db.prepare('SELECT COUNT(*) c FROM subjects').get().c,
    cameras: (() => { try { return db.prepare('SELECT COUNT(*) c FROM cameras').get().c } catch { return 2 } })(),
  }

  return { ok: true, cleared, filesRemoved, preserved }
}

module.exports = {
  UPLOADS_BASE,
  PHOTOS_DIR,
  TEST_VIDEOS_DIR,
  UNKNOWNS_DIR,
  STAFF_VIDEOS_DIR,
  RECORDINGS_DIR,
  getSetting,
  addSystemLog,
  getSessionOccupancySummary,
  processIncomingEvent,
  purgeExpiredUnknowns,
  resetOperationalData,
}
