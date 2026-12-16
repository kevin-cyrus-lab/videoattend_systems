const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const { createDatabase } = require('../db')
const { createApp } = require('../serverApp')
const { processIncomingEvent, getSessionOccupancySummary } = require('../attendanceService')
const { maskRtspUrl, encryptJson, decryptJson } = require('../crypto')

function makeTempDb(copyFromReal = false) {
  const tmpPath = path.join(os.tmpdir(), `va-test-${Date.now()}-${Math.random().toString(16).slice(2)}.db`)
  if (copyFromReal) {
    fs.copyFileSync(path.join(__dirname, '..', 'videoattend.db'), tmpPath)
  }
  const db = createDatabase(tmpPath)
  return {
    db,
    tmpPath,
    cleanup() {
      db.close()
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(tmpPath + suffix) } catch {}
      }
    },
  }
}

async function startTestServer(db) {
  const app = createApp(db)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('Non-destructive migration preserves existing records from videoattend.db', () => {
  const { db, cleanup } = makeTempDb(true)
  try {
    const students = db.prepare('SELECT COUNT(*) c FROM students').get().c
    const sessions = db.prepare('SELECT COUNT(*) c FROM sessions').get().c
    const attEvents = db.prepare('SELECT COUNT(*) c FROM attendance_events').get().c
    assert.ok(students >= 26, 'Expected existing students to be preserved')
    assert.ok(sessions >= 10, 'Expected existing sessions to be preserved')
    assert.ok(attEvents >= 10, 'Expected legacy live_events to be migrated')
  } finally {
    cleanup()
  }
})

test('Credential masking and AES-256-GCM biometric template encryption', () => {
  const masked = maskRtspUrl('rtsp://admin:SuperSecretPass99@172.33.15.101:554/stream1')
  assert.equal(masked, 'rtsp://****:****@172.33.15.101:554/stream1')
  assert.ok(!masked.includes('SuperSecretPass99'))

  const vec = [0.123, -0.456, 0.789]
  const enc = encryptJson(vec)
  assert.ok(!enc.includes('0.123'))
  const dec = decryptJson(enc)
  assert.deepEqual(dec, vec)
})

test('Entry, cooldown deduplication, exit, re-entry, unknown tracking, and restart survival', () => {
  const { db, tmpPath, cleanup } = makeTempDb(false)
  try {
    // Seed 2 students + 1 subject + active session
    db.prepare("INSERT INTO students(roll,student_id,reg_no,name,class,dept,year,active) VALUES(1,'SRM-001','9111001','Alice','CSE-A','CSE','Second Year',1)").run()
    db.prepare("INSERT INTO students(roll,student_id,reg_no,name,class,dept,year,active) VALUES(2,'SRM-002','9111002','Bob','CSE-A','CSE','Second Year',1)").run()
    db.prepare("INSERT OR IGNORE INTO subjects(id,name,faculty,class) VALUES(1,'Operating Systems','Demo Faculty','CSE-A')").run()
    db.prepare("INSERT INTO sessions(id,class,subject_id,period,date,status,created_by) VALUES(1,'CSE-A',1,1,'2026-12-11','active','Demo Faculty')").run()
    db.prepare("UPDATE system_settings SET value='20' WHERE key='event_cooldown_seconds'").run()

    // Strict camera role invariant
    const badRole = processIncomingEvent(db, {
      camera_role: 'entry', event_type: 'exit', roll: 1, track_id: 'ENT-T1', confidence: 82,
    })
    assert.equal(badRole.ok, false)

    // 1. Registered student enters
    const t0 = '2026-12-11T09:01:00.000Z'
    const e1 = processIncomingEvent(db, {
      event_uid: 'u1', camera_role: 'entry', event_type: 'entry', roll: 1, track_id: 'ENT-T1', confidence: 88.5, occurred_at: t0,
    })
    assert.equal(e1.ok, true)
    assert.equal(e1.kind, 'attendance_event')
    assert.equal(e1.summary.registeredInside, 1)

    // 2. Duplicate frame within cooldown (5s later) -> suppressed
    const e2 = processIncomingEvent(db, {
      event_uid: 'u2', camera_role: 'entry', event_type: 'entry', roll: 1, track_id: 'ENT-T1', confidence: 89.0, occurred_at: '2026-12-11T09:01:05.000Z',
    })
    assert.equal(e2.kind, 'duplicate_suppressed')

    // 3. Student exits
    const ex1 = processIncomingEvent(db, {
      event_uid: 'u3', camera_role: 'exit', event_type: 'exit', roll: 1, track_id: 'EXT-T1', confidence: 85.0, occurred_at: '2026-12-11T10:15:00.000Z',
    })
    assert.equal(ex1.ok, true)
    assert.equal(ex1.summary.registeredInside, 0)
    assert.equal(ex1.summary.exitedCount, 1)

    // 4. Student re-enters later -> new valid entry event recorded
    const e3 = processIncomingEvent(db, {
      event_uid: 'u4', camera_role: 'entry', event_type: 'entry', roll: 1, track_id: 'ENT-T2', confidence: 90.0, occurred_at: '2026-12-11T10:22:00.000Z',
    })
    assert.equal(e3.ok, true)
    assert.equal(e3.kind, 'attendance_event')
    assert.equal(e3.summary.registeredInside, 1)
    assert.equal(e3.summary.totalEntries, 2)

    // 5. Unknown student enters across multiple frames on same track -> 1 track only
    const unk1 = processIncomingEvent(db, {
      event_uid: 'unk-1', camera_role: 'entry', event_type: 'entry', is_unknown: true, unknown_action: 'create', track_id: 'ENT-T3', detection_confidence: 92.0, occurred_at: '2026-12-11T10:25:00.000Z',
    })
    assert.equal(unk1.kind, 'unknown_created')
    const unk1Update = processIncomingEvent(db, {
      event_uid: 'unk-1', camera_role: 'entry', event_type: 'entry', is_unknown: true, unknown_action: 'update', track_id: 'ENT-T3', detection_confidence: 94.0, observation_count: 15, occurred_at: '2026-12-11T10:25:04.000Z',
    })
    assert.equal(unk1Update.kind, 'unknown_update')

    // Second distinct unknown track
    const unk2 = processIncomingEvent(db, {
      event_uid: 'unk-2', camera_role: 'entry', event_type: 'entry', is_unknown: true, unknown_action: 'create', track_id: 'ENT-T4', detection_confidence: 91.0, occurred_at: '2026-12-11T10:26:00.000Z',
    })
    assert.equal(unk2.summary.unknownUniqueTracks, 2)
    assert.equal(unk2.summary.registeredInside, 1, 'Unknown detections must not corrupt registered occupancy')

    // 6. Database state survives application restart
    db.close()
    const reopened = createDatabase(tmpPath)
    const afterRestart = getSessionOccupancySummary(reopened, 1)
    assert.equal(afterRestart.registeredInside, 1)
    assert.equal(afterRestart.totalEntries, 2)
    assert.equal(afterRestart.totalExits, 1)
    assert.equal(afterRestart.unknownUniqueTracks, 2)
    reopened.close()
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpPath + suffix) } catch {}
    }
  }
})

test('HTTP API security: RBAC, masked credentials, no exposed embeddings, test-session isolation', async () => {
  const { db, cleanup } = makeTempDb(false)
  db.prepare("INSERT INTO students(roll,student_id,reg_no,name,class,dept,year,active) VALUES(1,'SRM-001','9111001','Alice','CSE-A','CSE','Second Year',1)").run()
  db.prepare("INSERT INTO biometric_templates(student_roll,sample_label,embedding_enc,quality_score,created_at) VALUES(1,'primary',?,90,?)")
    .run(encryptJson([0.1, 0.2, 0.3]), new Date().toISOString())
  db.prepare("INSERT OR IGNORE INTO subjects(id,name,faculty,class) VALUES(1,'OS','Demo Faculty','CSE-A')").run()
  db.prepare("INSERT INTO sessions(id,class,subject_id,period,date,status,created_by,is_test_session) VALUES(1,'CSE-A',1,1,'2026-12-11','active','Demo Faculty',0)").run()

  const srv = await startTestServer(db)
  try {
    const login = async (email, password) => {
      const r = await fetch(`${srv.baseUrl}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      return r.json()
    }

    const admin = await login('admin@demo', 'admin123')
    const reviewer = await login('reviewer@demo', 'review123')

    // Admin updates entry camera with credentials; response & GET must mask them
    const putCam = await fetch(`${srv.baseUrl}/api/cameras/entry`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Entry Camera', rtsp_url: 'rtsp://camadmin:Secret9988@172.33.15.101:554/stream1' }),
    })
    assert.equal(putCam.status, 200)
    const putData = await putCam.json()
    assert.ok(!JSON.stringify(putData).includes('Secret9988'))
    assert.ok(!JSON.stringify(putData).includes('camadmin'))

    const getCams = await fetch(`${srv.baseUrl}/api/cameras`, {
      headers: { Authorization: `Bearer ${reviewer.token}` },
    }).then((r) => r.json())
    assert.ok(!JSON.stringify(getCams).includes('Secret9988'))

    // Biometrics endpoint never leaks raw embedding vector
    const bioRes = await fetch(`${srv.baseUrl}/api/students/1/biometrics`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    }).then((r) => r.json())
    assert.equal(bioRes.templates.length, 1)
    assert.equal(bioRes.templates[0].embedding_enc, undefined)

    // Reviewer (read-only) blocked from modifying settings or reviewing attendance
    const revSettings = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${reviewer.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recognition_threshold: '0.30' }),
    })
    assert.equal(revSettings.status, 403)

    // Test event cannot pollute active non-test session #1
    const mixRes = await fetch(`${srv.baseUrl}/api/internal/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        camera_role: 'entry', event_type: 'entry', roll: 1, track_id: 'TEST-1', confidence: 90, is_test: true,
      }),
    })
    assert.equal(mixRes.status, 409)
  } finally {
    await srv.close()
    cleanup()
  }
})
