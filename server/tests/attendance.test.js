const test = require('node:test')
const assert = require('node:assert/strict')
process.env.DISABLE_CACHE_SYNC = '1'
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
    const srcBase = path.join(__dirname, '..', 'videoattend.db')
    fs.copyFileSync(srcBase, tmpPath)
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(srcBase + suffix)) {
        fs.copyFileSync(srcBase + suffix, tmpPath + suffix)
      }
    }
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
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        server.close(resolve)
      }),
  }
}

test('Non-destructive migration preserves existing records from videoattend.db', () => {
  const Database = require('better-sqlite3')
  const srcDb = new Database(path.join(__dirname, '..', 'videoattend.db'), { readonly: true })
  const beforeStudents = srcDb.prepare('SELECT COUNT(*) c FROM students').get().c
  const beforeTemplates = srcDb.prepare('SELECT COUNT(*) c FROM biometric_templates').get().c
  const beforeSessions = srcDb.prepare('SELECT COUNT(*) c FROM sessions').get().c
  const beforeSubjects = srcDb.prepare('SELECT COUNT(*) c FROM subjects').get().c
  srcDb.close()

  const { db, cleanup } = makeTempDb(true)
  try {
    const students = db.prepare('SELECT COUNT(*) c FROM students').get().c
    const templates = db.prepare('SELECT COUNT(*) c FROM biometric_templates').get().c
    const sessions = db.prepare('SELECT COUNT(*) c FROM sessions').get().c
    const subjects = db.prepare('SELECT COUNT(*) c FROM subjects').get().c
    assert.equal(students, beforeStudents)
    assert.equal(templates, beforeTemplates)
    assert.equal(sessions, beforeSessions)
    assert.equal(subjects, beforeSubjects)
    assert.ok(students >= 26, 'Expected students to be preserved')

    const entryCam = db.prepare("SELECT * FROM camera_configs WHERE role='entry'").get()
    const exitCam = db.prepare("SELECT * FROM camera_configs WHERE role='exit'").get()
    assert.equal(entryCam.gateway, '172.33.13.1')
    assert.equal(exitCam.gateway, '172.33.15.1')
    assert.equal(entryCam.management_ip, '192.168.1.227')
    assert.equal(exitCam.management_ip, '192.168.1.244')
    assert.equal(entryCam.transport, 'tcp')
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

    // Camera network/transport validation & preserving encrypted credentials on partial update
    const badIp = await fetch(`${srv.baseUrl}/api/cameras/entry`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip_address: '999.10.10.10' }),
    })
    assert.equal(badIp.status, 400)

    const badPort = await fetch(`${srv.baseUrl}/api/cameras/entry`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 70000 }),
    })
    assert.equal(badPort.status, 400)

    const badSubnet = await fetch(`${srv.baseUrl}/api/cameras/entry`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subnet_mask: '255.0.255.0' }),
    })
    assert.equal(badSubnet.status, 400)

    const okPartial = await fetch(`${srv.baseUrl}/api/cameras/exit`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        management_ip: '192.168.1.244',
        gateway: '172.33.15.1',
        subnet_mask: '255.255.255.0',
        transport: 'tcp',
        codec_preference: 'h264',
        connect_timeout_ms: 9000,
        read_timeout_ms: 6000,
      }),
    })
    assert.equal(okPartial.status, 200)
    const okPartialJson = await okPartial.json()
    assert.equal(okPartialJson.camera.management_ip, '192.168.1.244')
    assert.equal(okPartialJson.camera.gateway, '172.33.15.1')
    assert.equal(okPartialJson.camera.codec_preference, 'h264')
  } finally {
    await srv.close()
    cleanup()
  }
})

test('CampusVision VMS: multi-camera CRUD, groups, staff verification upload + SHA-256 + review case audit + RBAC', async () => {
  const { db, cleanup } = makeTempDb(false)
  db.prepare("INSERT OR IGNORE INTO subjects(id,name,faculty,class) VALUES(1,'Operating Systems','Demo Faculty','CSE-A')").run()
  db.prepare("INSERT INTO sessions(id,class,subject_id,period,date,status,created_by,is_test_session) VALUES(1,'CSE-A',1,1,'2026-12-16','active','Demo Faculty',0)").run()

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
    const campus = await login('campus@demo', 'campus123')
    const security = await login('security@demo', 'security123')
    const faculty = await login('faculty@demo', 'faculty123')
    const auditor = await login('auditor@demo', 'auditor123')

    // Security operator can view cameras & recordings, blocked from creating users
    const secUsers = await fetch(`${srv.baseUrl}/api/users`, { headers: { Authorization: `Bearer ${security.token}` } })
    assert.equal(secUsers.status, 403)

    // Auditor blocked from uploading staff verification or editing cameras
    const audPostCam = await fetch(`${srv.baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auditor.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Cam', ip_address: '172.33.15.105' }),
    })
    assert.equal(audPostCam.status, 403)

    // Campus admin creates a 3rd corridor camera + group without breaking entry/exit
    const addCam = await fetch(`${srv.baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${campus.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Block A Corridor West',
        role: 'corridor',
        ip_address: '172.33.15.105',
        port: 554,
        username: 'admin',
        password: 'HiddenPassword',
        recording_policy: 'event',
      }),
    })
    assert.equal(addCam.status, 200)
    const addCamData = await addCam.json()
    assert.ok(!JSON.stringify(addCamData).includes('HiddenPassword'))
    const newCamUid = addCamData.camera.camera_uid

    const grpRes = await fetch(`${srv.baseUrl}/api/camera-groups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Corridor Group A', camera_uids: ['entry', newCamUid] }),
    })
    assert.equal(grpRes.status, 200)

    // Primary entry/exit protected from accidental deletion
    const delEntry = await fetch(`${srv.baseUrl}/api/cameras/entry`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.token}` },
    })
    assert.equal(delEntry.status, 409)

    // Faculty uploads mobile verification video (multipart) -> SHA-256 hashed + opens Review Case
    const fd = new FormData()
    const fakeVideoBytes = Buffer.alloc(2048, 0x41)
    fd.append('video', new Blob([fakeVideoBytes], { type: 'video/mp4' }), 'sample_clip.mp4')
    fd.append('session_id', '1')
    fd.append('subject_id', '1')
    fd.append('classroom_label', 'Classroom 101')
    fd.append('duration_sec', '18')

    const upRes = await fetch(`${srv.baseUrl}/api/staff/verifications/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${faculty.token}` },
      body: fd,
    })
    assert.equal(upRes.status, 200)
    const upData = await upRes.json()
    assert.equal(upData.ok, true)
    assert.equal(upData.verification.sha256_hash.length, 64)
    assert.ok(upData.reviewCaseId > 0)

    // Second identical upload inside same session flags duplicate_of_uid
    const fd2 = new FormData()
    fd2.append('video', new Blob([fakeVideoBytes], { type: 'video/mp4' }), 'dup.mp4')
    fd2.append('session_id', '1')
    fd2.append('classroom_label', 'Classroom 101')
    const upRes2 = await fetch(`${srv.baseUrl}/api/staff/verifications/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${faculty.token}` },
      body: fd2,
    })
    const upData2 = await upRes2.json()
    assert.equal(upData2.verification.duplicate_of_uid, upData.verification.submission_uid)

    // Resolve the review case and verify immutable audit history is appended
    const resCase = await fetch(`${srv.baseUrl}/api/review-cases/${upData.reviewCaseId}/resolve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${campus.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'escalate', reason: 'Awaiting second doorway verification check' }),
    })
    assert.equal(resCase.status, 200)

    const caseDetail = await fetch(`${srv.baseUrl}/api/review-cases/${upData.reviewCaseId}`, {
      headers: { Authorization: `Bearer ${auditor.token}` },
    }).then((r) => r.json())
    assert.equal(caseDetail.caseItem.status, 'escalated')
    assert.ok(caseDetail.history.length >= 2)

    // Verify /healthz & Edge-to-Cloud push telemetry + snapshot relay
    const hz = await fetch(`${srv.baseUrl}/healthz`).then((r) => r.json())
    assert.equal(hz.ok, true)

    const fakeJpgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
    const edgePush = await fetch(`${srv.baseUrl}/api/internal/edge-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ai_status: { ok: true, loaded_students: 5, cameras: { entry: { status: 'connected', fps: 14.5 } } },
        snapshots: { entry: fakeJpgB64 },
      }),
    })
    assert.equal(edgePush.status, 200)

    const snapRes = await fetch(`${srv.baseUrl}/api/cameras/entry/snapshot`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    })
    assert.equal(snapRes.status, 200)
    assert.equal(snapRes.headers.get('content-type'), 'image/jpeg')

    // Operational Data Reset: blocked for faculty (403), succeeds for admin & preserves student dataset
    const resetForbidden = await fetch(`${srv.baseUrl}/api/system/reset-operational-data`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${faculty.token}` },
    })
    assert.equal(resetForbidden.status, 403)

    db.prepare("INSERT OR IGNORE INTO students(roll,student_id,reg_no,name,class,dept,year,active) VALUES(1,'SRM-001','9111001','Kept Student','CSE-A','CSE','Second Year',1)").run()
    db.prepare("INSERT INTO biometric_templates(student_roll,sample_label,embedding_enc,quality_score,created_at) VALUES(1,'primary',?,90,?)")
      .run(encryptJson([0.2, 0.3]), new Date().toISOString())

    const resetOk = await fetch(`${srv.baseUrl}/api/system/reset-operational-data`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}` },
    })
    assert.equal(resetOk.status, 200)
    const resetData = await resetOk.json()
    assert.equal(resetData.ok, true)
    assert.equal(resetData.preserved.students, 1)
    assert.equal(resetData.preserved.biometric_templates, 1)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM sessions').get().c, 0)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM review_cases').get().c, 0)
    assert.equal(db.prepare('SELECT COUNT(*) c FROM staff_verifications').get().c, 0)

    // Camera health history, bulk action & deduplicated notifications
    const hh = await fetch(`${srv.baseUrl}/api/cameras/entry/health-history`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    }).then((r) => r.json())
    assert.equal(hh.camera_uid, 'entry')

    const bulk = await fetch(`${srv.baseUrl}/api/cameras/bulk-action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'disable', camera_uids: ['exit'] }),
    })
    assert.equal(bulk.status, 200)

    const notifs = await fetch(`${srv.baseUrl}/api/notifications`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    }).then((r) => r.json())
    assert.ok(Array.isArray(notifs.notifications))

    // Clean up temporary uploaded test clips created during this test
    const svDir = path.join(__dirname, '..', 'uploads', 'staff_videos')
    for (const row of [upData.verification, upData2.verification]) {
      if (row?.stored_name) {
        try { fs.unlinkSync(path.join(svDir, row.stored_name)) } catch {}
      }
    }
  } finally {
    await srv.close()
    cleanup()
  }
})

test('Phase II: Dual concurrent classroom sessions, strict camera-room routing, and anti-spoof blocking', async () => {
  const { db, cleanup } = makeTempDb(false)
  db.prepare("INSERT INTO students(roll,student_id,reg_no,name,class,dept,year,active) VALUES(10,'SRM-10','9111010','ClassA Student','CSE-A','CSE','Second Year',1)").run()
  db.prepare("INSERT INTO students(roll,student_id,reg_no,name,class,dept,year,active) VALUES(20,'SRM-20','9111020','ClassB Student','CSE-B','CSE','Second Year',1)").run()

  const srv = await startTestServer(db)
  try {
    const admin = await fetch(`${srv.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@demo', password: 'admin123' }),
    }).then((r) => r.json())

    // Register Room 2 Entry & Exit cameras
    const c2In = await fetch(`${srv.baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Room2 Entry', role: 'entry', room_id: 2, ip_address: '172.33.15.103', camera_uid: 'room2-entry' }),
    })
    assert.equal(c2In.status, 200)

    const c2Out = await fetch(`${srv.baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Room2 Exit', role: 'exit', room_id: 2, ip_address: '172.33.15.104', camera_uid: 'room2-exit' }),
    })
    assert.equal(c2Out.status, 200)

    // Create & start parallel sessions for Room 1 (CSE-A) and Room 2 (CSE-B)
    const subj = db.prepare('SELECT id FROM subjects LIMIT 1').get()
    const today = new Date().toISOString().slice(0, 10)
    const s1 = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject_id: subj.id, class: 'CSE-A', room_id: 1, period: 1, date: today }),
    }).then((r) => r.json())
    const s2 = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject_id: subj.id, class: 'CSE-B', room_id: 2, period: 1, date: today }),
    }).then((r) => r.json())

    await fetch(`${srv.baseUrl}/api/sessions/${s1.id}/start`, { method: 'POST', headers: { Authorization: `Bearer ${admin.token}` } })
    await fetch(`${srv.baseUrl}/api/sessions/${s2.id}/start`, { method: 'POST', headers: { Authorization: `Bearer ${admin.token}` } })

    const activeRows = db.prepare("SELECT id, room_id, status FROM sessions WHERE status='active'").all()
    assert.equal(activeRows.length, 2, 'Both classrooms must remain active simultaneously')

    // Route event from Room 1 Entry camera -> lands ONLY in Room 1 session
    const ev1 = await fetch(`${srv.baseUrl}/api/internal/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_uid: 'dual-ev-1',
        camera_uid: 'entry',
        camera_role: 'entry',
        event_type: 'entry',
        is_unknown: false,
        roll: 10,
        confidence: 92,
      }),
    }).then((r) => r.json())
    assert.equal(ev1.sessionId, s1.id)

    // Route unknown person from Room 2 Entry camera -> lands ONLY in Room 2 session
    const ev2 = await fetch(`${srv.baseUrl}/api/internal/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_uid: 'dual-unk-2',
        camera_uid: 'room2-entry',
        camera_role: 'entry',
        event_type: 'entry',
        is_unknown: true,
        track_id: 'ROOM2-T0001',
        detection_confidence: 88,
      }),
    }).then((r) => r.json())
    assert.equal(ev2.sessionId, s2.id)

    // Spoof event on Room 2 -> creates spoof_alert review case WITHOUT marking Roll 20 inside
    const spoofRes = await fetch(`${srv.baseUrl}/api/internal/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_uid: 'dual-spoof-2',
        camera_uid: 'room2-entry',
        camera_role: 'entry',
        event_type: 'spoof_alert',
        liveness_flag: 'spoof_suspected',
        roll: 20,
        confidence: 81,
      }),
    }).then((r) => r.json())
    assert.equal(spoofRes.kind, 'spoof_blocked')
    assert.equal(spoofRes.summary.registeredInside, 0, 'Spoofed student must NOT be marked inside')
    const spoofCase = db.prepare("SELECT * FROM review_cases WHERE session_id=? AND case_type='spoof_alert'").get(s2.id)
    assert.ok(spoofCase)

    // Overview must report BOTH concurrent classroom dashboards independently
    const ov = await fetch(`${srv.baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    }).then((r) => r.json())
    assert.equal(ov.concurrentSessions.length, 2)
    const c1Ov = ov.concurrentSessions.find((c) => c.session.id === s1.id)
    const c2Ov = ov.concurrentSessions.find((c) => c.session.id === s2.id)
    assert.equal(c1Ov.summary.registeredInside, 1)
    assert.equal(c1Ov.summary.unknownInsideEstimate, 0)
    assert.equal(c2Ov.summary.registeredInside, 0)
    assert.equal(c2Ov.summary.unknownInsideEstimate, 1)
  } finally {
    await srv.close()
    cleanup()
  }
})
