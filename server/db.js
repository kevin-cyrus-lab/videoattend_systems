const path = require('path')
const Database = require('better-sqlite3')
const bcrypt = require('bcryptjs')
const { encryptText, parseRtspUrl } = require('./crypto')

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'videoattend.db')

function createDatabase(dbPath = DB_PATH) {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  return db
}

function columnExists(db, table, col) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all()
  return cols.some((c) => c.name === col)
}

function addColumnIfMissing(db, table, col, definition) {
  if (!columnExists(db, table, col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`)
  }
}

function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations(
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `)

  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version)
  )

  const recordMigration = (version, name) => {
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, name, applied_at) VALUES(?,?,?)')
      .run(version, name, new Date().toISOString())
  }

  // Migration 1: Legacy base tables (idempotent preservation)
  if (!applied.has(1)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users(
        id INTEGER PRIMARY KEY, email TEXT UNIQUE,
        password TEXT, name TEXT, role TEXT
      );
      CREATE TABLE IF NOT EXISTS students(
        id INTEGER PRIMARY KEY, roll INTEGER UNIQUE,
        student_id TEXT, reg_no TEXT, name TEXT,
        class TEXT, dept TEXT DEFAULT 'CSE',
        year TEXT DEFAULT 'Second Year',
        photo TEXT, active INTEGER DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS subjects(
        id INTEGER PRIMARY KEY, name TEXT,
        faculty TEXT, class TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions(
        id INTEGER PRIMARY KEY, class TEXT,
        subject_id INTEGER, period INTEGER, date TEXT,
        status TEXT DEFAULT 'draft', created_by TEXT,
        approved_by TEXT, approved_at TEXT,
        UNIQUE(class, subject_id, period, date)
      );
      CREATE TABLE IF NOT EXISTS evidence(
        id INTEGER PRIMARY KEY, session_id INTEGER,
        source TEXT, stored_name TEXT,
        original_name TEXT, created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS candidates(
        id INTEGER PRIMARY KEY, session_id INTEGER,
        source TEXT, roll INTEGER,
        result TEXT, confidence INTEGER, ts TEXT,
        UNIQUE(session_id, source, roll)
      );
      CREATE TABLE IF NOT EXISTS decisions(
        session_id INTEGER, roll INTEGER,
        decision TEXT, reason TEXT,
        by_user TEXT, at TEXT,
        PRIMARY KEY(session_id, roll)
      );
      CREATE TABLE IF NOT EXISTS records(
        session_id INTEGER, roll INTEGER,
        status TEXT, PRIMARY KEY(session_id, roll)
      );
      CREATE TABLE IF NOT EXISTS audit(
        id INTEGER PRIMARY KEY, at TEXT,
        who TEXT, action TEXT
      );
      CREATE TABLE IF NOT EXISTS live_events(
        id INTEGER PRIMARY KEY, session_id INTEGER,
        roll INTEGER, name TEXT, reg_no TEXT,
        event_type TEXT DEFAULT 'entry',
        confidence REAL, detected_at TEXT,
        is_unknown INTEGER DEFAULT 0
      );
    `)
    recordMigration(1, 'legacy_base_schema')
  }

  // Migration 2: Two-camera enterprise attendance, biometrics, occupancy, unknowns, settings
  if (!applied.has(2)) {
    db.transaction(() => {
      addColumnIfMissing(db, 'students', 'enrollment_date', 'TEXT')
      addColumnIfMissing(db, 'students', 'consent_status', "TEXT DEFAULT 'granted'")
      addColumnIfMissing(db, 'students', 'consent_updated_at', 'TEXT')
      addColumnIfMissing(db, 'students', 'biometric_count', 'INTEGER DEFAULT 0')
      addColumnIfMissing(db, 'students', 'updated_at', 'TEXT')

      addColumnIfMissing(db, 'sessions', 'session_name', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'start_time', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'end_time', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'operator_name', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'active_started_at', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'ended_at', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'notes', 'TEXT')
      addColumnIfMissing(db, 'sessions', 'is_test_session', 'INTEGER DEFAULT 0')

      db.exec(`
        CREATE TABLE IF NOT EXISTS biometric_templates(
          id INTEGER PRIMARY KEY,
          student_roll INTEGER NOT NULL,
          sample_label TEXT DEFAULT 'primary',
          embedding_enc TEXT NOT NULL,
          quality_score REAL DEFAULT 0,
          blur_score REAL DEFAULT 0,
          luma_score REAL DEFAULT 0,
          face_size INTEGER DEFAULT 0,
          created_at TEXT NOT NULL,
          created_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_biometric_roll ON biometric_templates(student_roll);

        CREATE TABLE IF NOT EXISTS attendance_events(
          id INTEGER PRIMARY KEY,
          event_uid TEXT UNIQUE,
          session_id INTEGER NOT NULL,
          student_roll INTEGER,
          student_name TEXT,
          reg_no TEXT,
          camera_role TEXT NOT NULL CHECK(camera_role IN ('entry', 'exit')),
          event_type TEXT NOT NULL CHECK(event_type IN ('entry', 'exit')),
          track_id TEXT,
          confidence REAL DEFAULT 0,
          face_quality REAL DEFAULT 0,
          lighting_status TEXT DEFAULT 'normal',
          liveness_flag TEXT DEFAULT 'unavailable',
          event_status TEXT DEFAULT 'confirmed',
          occurred_at TEXT NOT NULL,
          is_test INTEGER DEFAULT 0,
          notes TEXT,
          reviewed_by TEXT,
          reviewed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_att_events_session_time ON attendance_events(session_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS idx_att_events_roll_session ON attendance_events(student_roll, session_id);
        CREATE INDEX IF NOT EXISTS idx_att_events_camera_role ON attendance_events(camera_role);

        CREATE TABLE IF NOT EXISTS occupancy_state(
          session_id INTEGER NOT NULL,
          student_roll INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'inside',
          entry_count INTEGER DEFAULT 0,
          exit_count INTEGER DEFAULT 0,
          first_entry_at TEXT,
          last_entry_at TEXT,
          last_exit_at TEXT,
          last_confidence REAL DEFAULT 0,
          last_event_id INTEGER,
          needs_review INTEGER DEFAULT 0,
          review_reason TEXT,
          review_status TEXT DEFAULT 'none',
          reviewed_by TEXT,
          reviewed_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(session_id, student_roll)
        );
        CREATE INDEX IF NOT EXISTS idx_occupancy_session_state ON occupancy_state(session_id, state);

        CREATE TABLE IF NOT EXISTS unknown_detections(
          id INTEGER PRIMARY KEY,
          unknown_uid TEXT UNIQUE,
          session_id INTEGER NOT NULL,
          camera_role TEXT NOT NULL CHECK(camera_role IN ('entry', 'exit')),
          track_id TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          observation_count INTEGER DEFAULT 1,
          best_confidence REAL DEFAULT 0,
          detection_confidence REAL DEFAULT 0,
          lighting_status TEXT DEFAULT 'normal',
          review_status TEXT DEFAULT 'unreviewed',
          associated_roll INTEGER,
          thumbnail_path TEXT,
          reviewed_by TEXT,
          reviewed_at TEXT,
          notes TEXT,
          is_test INTEGER DEFAULT 0,
          expires_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_unknowns_session_status ON unknown_detections(session_id, review_status);
        CREATE INDEX IF NOT EXISTS idx_unknowns_track ON unknown_detections(session_id, camera_role, track_id);

        CREATE TABLE IF NOT EXISTS camera_configs(
          role TEXT PRIMARY KEY CHECK(role IN ('entry', 'exit')),
          name TEXT NOT NULL,
          ip_address TEXT NOT NULL,
          port INTEGER DEFAULT 554,
          stream_path TEXT DEFAULT '/stream1',
          rtsp_url_enc TEXT,
          has_credentials INTEGER DEFAULT 0,
          enabled INTEGER DEFAULT 1,
          zone_json TEXT,
          updated_at TEXT NOT NULL,
          updated_by TEXT
        );

        CREATE TABLE IF NOT EXISTS camera_health_logs(
          id INTEGER PRIMARY KEY,
          camera_role TEXT NOT NULL,
          status TEXT NOT NULL,
          fps REAL DEFAULT 0,
          latency_ms REAL DEFAULT 0,
          error_message TEXT,
          recorded_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_cam_health_role_time ON camera_health_logs(camera_role, recorded_at DESC);

        CREATE TABLE IF NOT EXISTS system_settings(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT
        );

        CREATE TABLE IF NOT EXISTS system_logs(
          id INTEGER PRIMARY KEY,
          level TEXT NOT NULL,
          component TEXT NOT NULL,
          message TEXT NOT NULL,
          details_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sys_logs_time ON system_logs(created_at DESC);
      `)

      // Backfill legacy live_events into attendance_events / unknown_detections so existing data is preserved
      const legacyEvents = db.prepare('SELECT * FROM live_events ORDER BY id ASC').all()
      const insAtt = db.prepare(`
        INSERT OR IGNORE INTO attendance_events(
          event_uid, session_id, student_roll, student_name, reg_no,
          camera_role, event_type, track_id, confidence, event_status, occurred_at, is_test
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)
      `)
      const insUnk = db.prepare(`
        INSERT OR IGNORE INTO unknown_detections(
          unknown_uid, session_id, camera_role, track_id,
          first_seen_at, last_seen_at, observation_count, detection_confidence,
          review_status, is_test
        ) VALUES(?,?,?,?,?,?,1,?,'unreviewed',0)
      `)

      for (const ev of legacyEvents) {
        const role = ev.event_type === 'exit' ? 'exit' : 'entry'
        if (ev.is_unknown) {
          insUnk.run(
            `legacy-unk-${ev.id}`,
            ev.session_id,
            role,
            `LEGACY-${ev.id}`,
            ev.detected_at,
            ev.detected_at,
            ev.confidence || 0
          )
        } else if (ev.roll) {
          insAtt.run(
            `legacy-ev-${ev.id}`,
            ev.session_id,
            ev.roll,
            ev.name,
            ev.reg_no || '',
            role,
            role,
            `LEGACY-${ev.id}`,
            ev.confidence || 0,
            'confirmed',
            ev.detected_at
          )
        }
      }

      recordMigration(2, 'two_camera_enterprise_schema')
    })()
  }

  // Migration 3: Calibrate live 2K CCTV thresholds (only updates untouched system_init defaults)
  if (!applied.has(3)) {
    db.transaction(() => {
      const now = new Date().toISOString()
      const updates = [
        ['recognition_threshold', '0.42'],
        ['recognition_margin', '0.04'],
        ['min_face_score', '0.72'],
        ['min_face_size_px', '36'],
        ['blur_threshold', '22'],
        ['inference_interval_ms', '250'],
      ]
      const stmt = db.prepare(
        "UPDATE system_settings SET value=?, updated_at=? WHERE key=? AND updated_by='system_init'"
      )
      for (const [k, v] of updates) {
        stmt.run(v, now, k)
      }
      recordMigration(3, 'cctv_threshold_calibration')
    })()
  }

  seedDefaults(db)
  rebuildOccupancyIfEmpty(db)
}

function seedDefaults(db) {
  const now = new Date().toISOString()

  if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) {
    const u = db.prepare('INSERT INTO users(email,password,name,role) VALUES(?,?,?,?)')
    u.run('admin@demo', bcrypt.hashSync('admin123', 10), 'Administrator', 'admin')
    u.run('faculty@demo', bcrypt.hashSync('faculty123', 10), 'Demo Faculty', 'faculty')
    u.run('reviewer@demo', bcrypt.hashSync('review123', 10), 'Read-Only Viewer', 'reviewer')
  }

  if (db.prepare('SELECT COUNT(*) c FROM subjects').get().c === 0) {
    const sb = db.prepare('INSERT INTO subjects(name,faculty,class) VALUES(?,?,?)')
    sb.run('Data Structures', 'Dr. Meenakshi R', 'CSE-A')
    sb.run('Operating Systems', 'Demo Faculty', 'CSE-A')
    sb.run('Database Management Systems', 'Prof. Suresh K', 'CSE-B')
    sb.run('Computer Networks', 'Dr. Anitha P', 'CSE-B')
  }

  // Seed default camera configs from env (never hardcoded credentials)
  const seedCamera = (role, defaultName, defaultIp, envUrl) => {
    const existing = db.prepare('SELECT role FROM camera_configs WHERE role=?').get(role)
    if (existing) return
    const rawUrl = envUrl || `rtsp://USERNAME:PASSWORD@${defaultIp}:554/stream1`
    const parsed = parseRtspUrl(rawUrl)
    db.prepare(`
      INSERT INTO camera_configs(role, name, ip_address, port, stream_path, rtsp_url_enc, has_credentials, enabled, updated_at, updated_by)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(
      role,
      defaultName,
      parsed.valid ? parsed.ip : defaultIp,
      parsed.valid ? parsed.port : 554,
      parsed.valid ? parsed.streamPath : '/stream1',
      encryptText(rawUrl),
      parsed.valid && parsed.hasCredentials ? 1 : 0,
      1,
      now,
      'system_init'
    )
  }

  seedCamera('entry', process.env.ENTRY_CAMERA_NAME || 'Entry Camera', process.env.ENTRY_CAMERA_IP || '172.33.15.101', process.env.ENTRY_CAMERA_URL)
  seedCamera('exit', process.env.EXIT_CAMERA_NAME || 'Exit Camera', process.env.EXIT_CAMERA_IP || '172.33.15.102', process.env.EXIT_CAMERA_URL)

  // Default system settings
  const defaults = {
    campus_timezone: process.env.CAMPUS_TIMEZONE || 'Asia/Kolkata',
    recognition_threshold: process.env.RECOGNITION_THRESHOLD || '0.42',
    recognition_margin: process.env.RECOGNITION_MARGIN || '0.04',
    min_face_score: process.env.MIN_FACE_SCORE || '0.72',
    min_face_size_px: process.env.MIN_FACE_SIZE_PX || '36',
    blur_threshold: process.env.BLUR_THRESHOLD || '22',
    low_light_luma_threshold: process.env.LOW_LIGHT_LUMA_THRESHOLD || '55',
    enhance_low_light: process.env.ENHANCE_LOW_LIGHT || 'true',
    inference_interval_ms: process.env.INFERENCE_INTERVAL_MS || '250',
    event_cooldown_seconds: process.env.EVENT_COOLDOWN_SECONDS || '20',
    track_expiry_seconds: process.env.TRACK_EXPIRY_SECONDS || '6',
    confirmation_frames: process.env.CONFIRMATION_FRAMES || '2',
    unknown_retention_days: process.env.UNKNOWN_RETENTION_DAYS || '7',
    store_unknown_thumbnails: process.env.STORE_UNKNOWN_THUMBNAILS || 'false',
    test_mode_enabled: process.env.TEST_MODE_ENABLED || 'false',
    camera_subnet_cidr: process.env.CAMERA_SUBNET_CIDR || '172.33.15.0/24',
    camera_gateway: process.env.CAMERA_GATEWAY || '172.33.13.1',
  }

  const insSetting = db.prepare(`
    INSERT OR IGNORE INTO system_settings(key, value, updated_at, updated_by)
    VALUES(?,?,?,?)
  `)
  for (const [k, v] of Object.entries(defaults)) {
    insSetting.run(k, String(v), now, 'system_init')
  }
}

function applyOccupancyEvent(db, event) {
  const {
    id: eventId,
    session_id: sessionId,
    student_roll: roll,
    camera_role: cameraRole,
    occurred_at: occurredAt,
    confidence,
  } = event

  if (!roll || !sessionId) return null

  const existing = db.prepare('SELECT * FROM occupancy_state WHERE session_id=? AND student_roll=?').get(sessionId, roll)
  const now = new Date().toISOString()

  if (!existing) {
    if (cameraRole === 'entry') {
      db.prepare(`
        INSERT INTO occupancy_state(
          session_id, student_roll, state, entry_count, exit_count,
          first_entry_at, last_entry_at, last_confidence, last_event_id,
          needs_review, review_reason, updated_at
        ) VALUES(?, ?, 'inside', 1, 0, ?, ?, ?, ?, 0, NULL, ?)
      `).run(sessionId, roll, occurredAt, occurredAt, confidence || 0, eventId, now)
    } else {
      // Exit observed without any prior entry in this session -> flag contradictory / missing entry
      db.prepare(`
        INSERT INTO occupancy_state(
          session_id, student_roll, state, entry_count, exit_count,
          last_exit_at, last_confidence, last_event_id,
          needs_review, review_reason, updated_at
        ) VALUES(?, ?, 'uncertain', 0, 1, ?, ?, ?, 1, 'Exit observed without prior entry event', ?)
      `).run(sessionId, roll, occurredAt, confidence || 0, eventId, now)
    }
    return db.prepare('SELECT * FROM occupancy_state WHERE session_id=? AND student_roll=?').get(sessionId, roll)
  }

  if (cameraRole === 'entry') {
    const newEntryCount = (existing.entry_count || 0) + 1
    // If already inside and another distinct entry happened after cooldown, flag for review unless exited first
    const alreadyInside = existing.state === 'inside'
    db.prepare(`
      UPDATE occupancy_state
      SET state = 'inside',
          entry_count = ?,
          first_entry_at = COALESCE(first_entry_at, ?),
          last_entry_at = ?,
          last_confidence = ?,
          last_event_id = ?,
          needs_review = CASE WHEN ? = 1 THEN 1 ELSE needs_review END,
          review_reason = CASE WHEN ? = 1 THEN 'Repeated entry without recorded exit' ELSE review_reason END,
          updated_at = ?
      WHERE session_id=? AND student_roll=?
    `).run(newEntryCount, occurredAt, occurredAt, confidence || 0, eventId, alreadyInside ? 1 : 0, alreadyInside ? 1 : 0, now, sessionId, roll)
  } else {
    const newExitCount = (existing.exit_count || 0) + 1
    const contradictory = existing.state === 'exited' || existing.entry_count === 0
    db.prepare(`
      UPDATE occupancy_state
      SET state = ?,
          exit_count = ?,
          last_exit_at = ?,
          last_confidence = ?,
          last_event_id = ?,
          needs_review = CASE WHEN ? = 1 THEN 1 ELSE needs_review END,
          review_reason = CASE WHEN ? = 1 THEN 'Exit observed while not currently inside' ELSE review_reason END,
          updated_at = ?
      WHERE session_id=? AND student_roll=?
    `).run(
      contradictory ? 'uncertain' : 'exited',
      newExitCount,
      occurredAt,
      confidence || 0,
      eventId,
      contradictory ? 1 : 0,
      contradictory ? 1 : 0,
      now,
      sessionId,
      roll
    )
  }

  return db.prepare('SELECT * FROM occupancy_state WHERE session_id=? AND student_roll=?').get(sessionId, roll)
}

function rebuildOccupancyIfEmpty(db) {
  const count = db.prepare('SELECT COUNT(*) c FROM occupancy_state').get().c
  if (count > 0) return
  const events = db.prepare('SELECT * FROM attendance_events WHERE student_roll IS NOT NULL ORDER BY occurred_at ASC, id ASC').all()
  if (!events.length) return
  db.transaction(() => {
    for (const ev of events) {
      applyOccupancyEvent(db, ev)
    }
  })()
}

module.exports = {
  createDatabase,
  applyOccupancyEvent,
  rebuildOccupancyIfEmpty,
}
