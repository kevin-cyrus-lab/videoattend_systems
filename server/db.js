const path = require('path')
const fs = require('fs')
const Database = require('better-sqlite3')
const bcrypt = require('bcryptjs')
const { encryptText, parseRtspUrl } = require('./crypto')

const DB_PATH = process.env.DB_PATH || path.join(process.env.DATA_DIR || __dirname, 'videoattend.db')

function createDatabase(dbPath = DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  }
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

  // Migration 4: Camera-specific network, management IP, transport, codec, and timeout options
  if (!applied.has(4)) {
    db.transaction(() => {
      addColumnIfMissing(db, 'camera_configs', 'management_ip', 'TEXT')
      addColumnIfMissing(db, 'camera_configs', 'subnet_mask', "TEXT DEFAULT '255.255.255.0'")
      addColumnIfMissing(db, 'camera_configs', 'gateway', 'TEXT')
      addColumnIfMissing(db, 'camera_configs', 'transport', "TEXT DEFAULT 'tcp'")
      addColumnIfMissing(db, 'camera_configs', 'codec_preference', "TEXT DEFAULT 'auto'")
      addColumnIfMissing(db, 'camera_configs', 'connect_timeout_ms', 'INTEGER DEFAULT 8000')
      addColumnIfMissing(db, 'camera_configs', 'read_timeout_ms', 'INTEGER DEFAULT 5000')

      db.prepare(`
        UPDATE camera_configs
        SET management_ip = COALESCE(management_ip, ?),
            subnet_mask = COALESCE(subnet_mask, ?),
            gateway = COALESCE(gateway, ?),
            transport = COALESCE(transport, ?),
            codec_preference = COALESCE(codec_preference, ?),
            connect_timeout_ms = COALESCE(connect_timeout_ms, ?),
            read_timeout_ms = COALESCE(read_timeout_ms, ?)
        WHERE role = 'entry'
      `).run(
        process.env.ENTRY_CAMERA_MANAGEMENT_IP || '192.168.1.227',
        process.env.ENTRY_CAMERA_SUBNET_MASK || '255.255.255.0',
        process.env.ENTRY_CAMERA_GATEWAY || '172.33.13.1',
        process.env.ENTRY_CAMERA_TRANSPORT || 'tcp',
        process.env.ENTRY_CAMERA_CODEC || 'auto',
        Number(process.env.RTSP_CONNECT_TIMEOUT_MS || 8000),
        Number(process.env.RTSP_READ_TIMEOUT_MS || 5000)
      )

      db.prepare(`
        UPDATE camera_configs
        SET management_ip = COALESCE(management_ip, ?),
            subnet_mask = COALESCE(subnet_mask, ?),
            gateway = COALESCE(gateway, ?),
            transport = COALESCE(transport, ?),
            codec_preference = COALESCE(codec_preference, ?),
            connect_timeout_ms = COALESCE(connect_timeout_ms, ?),
            read_timeout_ms = COALESCE(read_timeout_ms, ?)
        WHERE role = 'exit'
      `).run(
        process.env.EXIT_CAMERA_MANAGEMENT_IP || '192.168.1.244',
        process.env.EXIT_CAMERA_SUBNET_MASK || '255.255.255.0',
        process.env.EXIT_CAMERA_GATEWAY || '172.33.15.1',
        process.env.EXIT_CAMERA_TRANSPORT || 'tcp',
        process.env.EXIT_CAMERA_CODEC || 'auto',
        Number(process.env.RTSP_CONNECT_TIMEOUT_MS || 8000),
        Number(process.env.RTSP_READ_TIMEOUT_MS || 5000)
      )

      recordMigration(4, 'camera_network_and_stream_options')
    })()
  }

  // Migration 5: CampusVision Multi-Camera VMS, Topology, Staff Verification, Review Cases, Recordings & RBAC
  if (!applied.has(5)) {
    db.transaction(() => {
      addColumnIfMissing(db, 'users', 'department', "TEXT DEFAULT 'CSE'")
      addColumnIfMissing(db, 'users', 'phone', 'TEXT')
      addColumnIfMissing(db, 'users', 'status', "TEXT DEFAULT 'active'")
      addColumnIfMissing(db, 'users', 'last_login_at', 'TEXT')
      addColumnIfMissing(db, 'users', 'permissions_json', 'TEXT')

      addColumnIfMissing(db, 'sessions', 'room_id', 'INTEGER')
      addColumnIfMissing(db, 'sessions', 'building_id', 'INTEGER')
      addColumnIfMissing(db, 'sessions', 'schedule_id', 'INTEGER')

      addColumnIfMissing(db, 'attendance_events', 'camera_uid', 'TEXT')
      addColumnIfMissing(db, 'attendance_events', 'snapshot_path', 'TEXT')
      addColumnIfMissing(db, 'unknown_detections', 'camera_uid', 'TEXT')

      db.exec(`
        CREATE TABLE IF NOT EXISTS campuses(
          id INTEGER PRIMARY KEY,
          code TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          timezone TEXT DEFAULT 'Asia/Kolkata',
          address TEXT,
          status TEXT DEFAULT 'active',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS buildings(
          id INTEGER PRIMARY KEY,
          campus_id INTEGER NOT NULL,
          code TEXT NOT NULL,
          name TEXT NOT NULL,
          floors_count INTEGER DEFAULT 2,
          status TEXT DEFAULT 'active',
          map_x REAL DEFAULT 50,
          map_y REAL DEFAULT 50,
          created_at TEXT NOT NULL,
          UNIQUE(campus_id, code)
        );

        CREATE TABLE IF NOT EXISTS floors(
          id INTEGER PRIMARY KEY,
          building_id INTEGER NOT NULL,
          floor_number INTEGER NOT NULL,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(building_id, floor_number)
        );

        CREATE TABLE IF NOT EXISTS rooms(
          id INTEGER PRIMARY KEY,
          floor_id INTEGER NOT NULL,
          building_id INTEGER NOT NULL,
          code TEXT NOT NULL,
          name TEXT NOT NULL,
          room_type TEXT DEFAULT 'classroom',
          department TEXT DEFAULT 'CSE',
          capacity INTEGER DEFAULT 60,
          map_x REAL DEFAULT 50,
          map_y REAL DEFAULT 50,
          created_at TEXT NOT NULL,
          UNIQUE(building_id, code)
        );

        CREATE TABLE IF NOT EXISTS cameras(
          id INTEGER PRIMARY KEY,
          camera_uid TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          manufacturer TEXT DEFAULT 'Campus IP CCTV',
          model TEXT DEFAULT 'RTSP H.264/H.265',
          serial_number TEXT,
          management_ip TEXT,
          ip_address TEXT NOT NULL,
          port INTEGER DEFAULT 554,
          stream_path TEXT DEFAULT '/stream1',
          substream_path TEXT DEFAULT '/stream2',
          onvif_endpoint TEXT,
          protocol TEXT DEFAULT 'rtsp',
          rtsp_url_enc TEXT,
          substream_url_enc TEXT,
          has_credentials INTEGER DEFAULT 0,
          codec TEXT DEFAULT 'auto',
          codec_preference TEXT DEFAULT 'auto',
          resolution TEXT,
          fps_target REAL DEFAULT 15,
          transport TEXT DEFAULT 'tcp',
          connect_timeout_ms INTEGER DEFAULT 8000,
          read_timeout_ms INTEGER DEFAULT 5000,
          subnet_mask TEXT DEFAULT '255.255.255.0',
          gateway TEXT,
          campus_id INTEGER DEFAULT 1,
          building_id INTEGER,
          floor_id INTEGER,
          room_id INTEGER,
          physical_location TEXT,
          direction TEXT DEFAULT 'inward',
          role TEXT NOT NULL DEFAULT 'classroom',
          enabled INTEGER DEFAULT 1,
          attendance_eligible INTEGER DEFAULT 1,
          recording_policy TEXT DEFAULT 'event',
          status TEXT DEFAULT 'disconnected',
          last_connected_at TEXT,
          last_frame_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_cameras_role ON cameras(role);
        CREATE INDEX IF NOT EXISTS idx_cameras_building_room ON cameras(building_id, room_id);

        CREATE TABLE IF NOT EXISTS camera_groups(
          id INTEGER PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          group_type TEXT DEFAULT 'attendance_zone',
          description TEXT,
          building_id INTEGER,
          department TEXT,
          created_by TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS camera_group_members(
          group_id INTEGER NOT NULL,
          camera_uid TEXT NOT NULL,
          sort_order INTEGER DEFAULT 0,
          PRIMARY KEY(group_id, camera_uid)
        );

        CREATE TABLE IF NOT EXISTS camera_layouts(
          id INTEGER PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          grid_mode TEXT DEFAULT '2x2',
          owner_id INTEGER,
          is_shared INTEGER DEFAULT 1,
          tiles_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS class_schedules(
          id INTEGER PRIMARY KEY,
          subject_id INTEGER NOT NULL,
          class_name TEXT NOT NULL,
          department TEXT DEFAULT 'CSE',
          faculty_user_id INTEGER,
          faculty_name TEXT,
          room_id INTEGER,
          day_of_week TEXT DEFAULT 'Mon-Fri',
          start_time TEXT NOT NULL,
          end_time TEXT NOT NULL,
          period INTEGER DEFAULT 1,
          active INTEGER DEFAULT 1,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS staff_verifications(
          id INTEGER PRIMARY KEY,
          submission_uid TEXT UNIQUE NOT NULL,
          session_id INTEGER,
          subject_id INTEGER,
          staff_user_id INTEGER NOT NULL,
          staff_name TEXT NOT NULL,
          classroom_label TEXT,
          room_id INTEGER,
          duration_sec REAL DEFAULT 0,
          file_size_bytes INTEGER DEFAULT 0,
          mime_type TEXT,
          stored_name TEXT NOT NULL,
          original_name TEXT,
          sha256_hash TEXT NOT NULL,
          duplicate_of_uid TEXT,
          device_info_json TEXT,
          captured_client_at TEXT,
          submitted_at TEXT NOT NULL,
          processing_status TEXT DEFAULT 'pending',
          ai_quality_status TEXT DEFAULT 'pending',
          detected_faces_count INTEGER DEFAULT 0,
          candidate_matches_json TEXT,
          ai_summary_json TEXT,
          outcome TEXT DEFAULT 'pending',
          review_decision TEXT,
          decision_reason TEXT,
          reviewed_by TEXT,
          reviewed_at TEXT,
          expires_at TEXT,
          is_test INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_staff_ver_session ON staff_verifications(session_id, submitted_at DESC);
        CREATE INDEX IF NOT EXISTS idx_staff_ver_staff ON staff_verifications(staff_user_id, submitted_at DESC);
        CREATE INDEX IF NOT EXISTS idx_staff_ver_hash ON staff_verifications(sha256_hash);

        CREATE TABLE IF NOT EXISTS review_cases(
          id INTEGER PRIMARY KEY,
          case_uid TEXT UNIQUE NOT NULL,
          session_id INTEGER,
          case_type TEXT NOT NULL,
          severity TEXT DEFAULT 'medium',
          camera_uid TEXT,
          event_uid TEXT,
          unknown_uid TEXT,
          staff_verification_id INTEGER,
          student_roll INTEGER,
          candidate_rolls_json TEXT,
          confidence REAL DEFAULT 0,
          face_quality REAL DEFAULT 0,
          lighting_status TEXT DEFAULT 'normal',
          snapshot_path TEXT,
          reference_photo TEXT,
          clip_recording_id INTEGER,
          status TEXT DEFAULT 'open',
          assigned_to INTEGER,
          resolution_decision TEXT,
          resolution_reason TEXT,
          resolved_by TEXT,
          resolved_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          is_test INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_review_cases_status ON review_cases(status, severity, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_review_cases_session ON review_cases(session_id, status);

        CREATE TABLE IF NOT EXISTS review_case_history(
          id INTEGER PRIMARY KEY,
          case_id INTEGER NOT NULL,
          action TEXT NOT NULL,
          previous_status TEXT,
          new_status TEXT,
          previous_roll INTEGER,
          new_roll INTEGER,
          reason TEXT NOT NULL,
          actor_id INTEGER,
          actor_name TEXT NOT NULL,
          actor_role TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_review_history_case ON review_case_history(case_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS recordings(
          id INTEGER PRIMARY KEY,
          recording_uid TEXT UNIQUE NOT NULL,
          camera_uid TEXT NOT NULL,
          session_id INTEGER,
          recording_type TEXT DEFAULT 'event',
          trigger_source TEXT,
          stored_name TEXT NOT NULL,
          thumbnail_name TEXT,
          duration_sec REAL DEFAULT 0,
          file_size_bytes INTEGER DEFAULT 0,
          sha256_hash TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          bookmarked INTEGER DEFAULT 0,
          bookmark_note TEXT,
          expires_at TEXT,
          created_at TEXT NOT NULL,
          is_test INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_recordings_cam_time ON recordings(camera_uid, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_recordings_session ON recordings(session_id);

        CREATE TABLE IF NOT EXISTS retention_policies(
          policy_key TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          category TEXT NOT NULL,
          retention_days INTEGER NOT NULL,
          auto_delete INTEGER DEFAULT 1,
          encrypt_at_rest INTEGER DEFAULT 0,
          description TEXT,
          updated_by TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notifications(
          id INTEGER PRIMARY KEY,
          target_role TEXT,
          severity TEXT DEFAULT 'info',
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          link_page TEXT,
          entity_uid TEXT,
          read_flag INTEGER DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(read_flag, created_at DESC);
      `)

      const now = new Date().toISOString()

      // Seed default campus, buildings, floors, and rooms
      db.prepare(`
        INSERT OR IGNORE INTO campuses(id, code, name, timezone, address, status, created_at)
        VALUES(1, 'CAMPUS-A', 'Main Engineering Campus', ?, 'Academic Block A & B', 'active', ?)
      `).run(process.env.CAMPUS_TIMEZONE || 'Asia/Kolkata', now)

      db.prepare(`
        INSERT OR IGNORE INTO buildings(id, campus_id, code, name, floors_count, status, map_x, map_y, created_at)
        VALUES(1, 1, 'BLK-A', 'Block A — Academic Wing', 2, 'active', 32, 42, ?)
      `).run(now)
      db.prepare(`
        INSERT OR IGNORE INTO buildings(id, campus_id, code, name, floors_count, status, map_x, map_y, created_at)
        VALUES(2, 1, 'BLK-B', 'Block B — Labs & Library', 2, 'active', 68, 56, ?)
      `).run(now)

      db.prepare('INSERT OR IGNORE INTO floors(id, building_id, floor_number, name, created_at) VALUES(1, 1, 0, ?, ?)').run('Ground Floor', now)
      db.prepare('INSERT OR IGNORE INTO floors(id, building_id, floor_number, name, created_at) VALUES(2, 1, 1, ?, ?)').run('First Floor', now)
      db.prepare('INSERT OR IGNORE INTO floors(id, building_id, floor_number, name, created_at) VALUES(3, 2, 0, ?, ?)').run('Ground Floor', now)

      const seedRoom = db.prepare(`
        INSERT OR IGNORE INTO rooms(id, floor_id, building_id, code, name, room_type, department, capacity, map_x, map_y, created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)
      `)
      seedRoom.run(1, 1, 1, 'A-101', 'Classroom 101 (Main CSE Hall)', 'classroom', 'CSE', 65, 28, 36, now)
      seedRoom.run(2, 1, 1, 'A-102', 'Classroom 102', 'classroom', 'CSE', 60, 44, 36, now)
      seedRoom.run(3, 1, 1, 'A-ENT', 'Main Entry Gate Portal', 'corridor', 'Security', 30, 18, 55, now)
      seedRoom.run(4, 2, 1, 'A-201', 'First Floor Corridor', 'corridor', 'CSE', 40, 38, 22, now)
      seedRoom.run(5, 3, 2, 'B-LAB1', 'AI & Systems Lab 201', 'laboratory', 'CSE', 50, 72, 48, now)
      seedRoom.run(6, 3, 2, 'B-LIB', 'Central Reference Library', 'library', 'All', 120, 66, 68, now)

      // Backfill existing camera_configs (entry & exit) into multi-camera table
      const existingConfigs = db.prepare('SELECT * FROM camera_configs').all()
      const insCam = db.prepare(`
        INSERT OR IGNORE INTO cameras(
          camera_uid, name, management_ip, ip_address, port, stream_path, substream_path,
          protocol, rtsp_url_enc, has_credentials, codec, codec_preference, transport,
          connect_timeout_ms, read_timeout_ms, subnet_mask, gateway,
          campus_id, building_id, floor_id, room_id, physical_location, direction,
          role, enabled, attendance_eligible, recording_policy, created_at, updated_at, updated_by
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `)
      for (const cfg of existingConfigs) {
        const isEntry = cfg.role === 'entry'
        insCam.run(
          cfg.role,
          cfg.name || (isEntry ? 'Entry Camera' : 'Exit Camera'),
          cfg.management_ip || (isEntry ? '192.168.1.227' : '192.168.1.244'),
          cfg.ip_address,
          cfg.port || 554,
          cfg.stream_path || '/stream1',
          '/stream2',
          'rtsp',
          cfg.rtsp_url_enc,
          cfg.has_credentials ? 1 : 0,
          cfg.codec_preference || 'auto',
          cfg.codec_preference || 'auto',
          cfg.transport || 'tcp',
          cfg.connect_timeout_ms || 8000,
          cfg.read_timeout_ms || 5000,
          cfg.subnet_mask || '255.255.255.0',
          cfg.gateway || (isEntry ? '172.33.13.1' : '172.33.15.1'),
          1,
          1,
          1,
          isEntry ? 1 : 1,
          isEntry ? 'Block A • Ground Floor • Main Entry Portal' : 'Block A • Ground Floor • Main Exit Portal',
          isEntry ? 'entry_inward' : 'exit_outward',
          cfg.role,
          cfg.enabled ? 1 : 0,
          1,
          'event',
          now,
          cfg.updated_at || now,
          cfg.updated_by || 'migration_5'
        )
      }

      // Default camera groups & layouts
      db.prepare(`
        INSERT OR IGNORE INTO camera_groups(id, name, group_type, description, building_id, department, created_by, created_at)
        VALUES(1, 'Classroom 101 Entry & Exit Pair', 'attendance_zone', 'Primary synchronized IN/OUT attendance cameras for Classroom 101', 1, 'CSE', 'system_init', ?)
      `).run(now)
      db.prepare(`
        INSERT OR IGNORE INTO camera_groups(id, name, group_type, description, building_id, department, created_by, created_at)
        VALUES(2, 'Block A Security & Corridors', 'building', 'All cameras deployed in Block A Academic Wing', 1, 'Security', 'system_init', ?)
      `).run(now)
      db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(1, ?, 1)').run('entry')
      db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(1, ?, 2)').run('exit')
      db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(2, ?, 1)').run('entry')
      db.prepare('INSERT OR IGNORE INTO camera_group_members(group_id, camera_uid, sort_order) VALUES(2, ?, 2)').run('exit')

      db.prepare(`
        INSERT OR IGNORE INTO camera_layouts(id, name, grid_mode, is_shared, tiles_json, created_at, updated_at)
        VALUES(1, 'Primary Entry / Exit Split', '1x2', 1, ?, ?, ?)
      `).run(JSON.stringify(['entry', 'exit']), now, now)
      db.prepare(`
        INSERT OR IGNORE INTO camera_layouts(id, name, grid_mode, is_shared, tiles_json, created_at, updated_at)
        VALUES(2, 'Control Room 2x2 Matrix', '2x2', 1, ?, ?, ?)
      `).run(JSON.stringify(['entry', 'exit']), now, now)

      // Seed retention policies
      const seedPolicy = db.prepare(`
        INSERT OR IGNORE INTO retention_policies(policy_key, label, category, retention_days, auto_delete, encrypt_at_rest, description, updated_by, updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)
      `)
      seedPolicy.run('unknown_crops', 'Unregistered Face Crops', 'biometric', 7, 1, 1, 'Short-lived thumbnails of unregistered observations', 'system_init', now)
      seedPolicy.run('staff_verification_videos', 'Staff Verification Clips', 'evidence', 30, 1, 0, 'Mobile classroom evidence clips uploaded by faculty', 'system_init', now)
      seedPolicy.run('cctv_event_clips', 'CCTV Event Recordings', 'surveillance', 14, 1, 0, 'Attendance and review event snapshots and clips', 'system_init', now)
      seedPolicy.run('audit_records', 'Immutable Decision Audit Logs', 'compliance', 365, 0, 0, 'Compliance and attendance review decision trail', 'system_init', now)

      // Update backfilled attendance_events / unknown_detections camera_uid
      db.prepare("UPDATE attendance_events SET camera_uid = camera_role WHERE camera_uid IS NULL").run()
      db.prepare("UPDATE unknown_detections SET camera_uid = camera_role WHERE camera_uid IS NULL").run()

      recordMigration(5, 'campusvision_multi_camera_and_verification_schema')
    })()
  }

  seedDefaults(db)
  rebuildOccupancyIfEmpty(db)
}

function seedDefaults(db) {
  const now = new Date().toISOString()

  if (db.prepare('SELECT COUNT(*) c FROM users').get().c === 0) {
    const u = db.prepare('INSERT INTO users(email,password,name,role,department) VALUES(?,?,?,?,?)')
    u.run('admin@demo', bcrypt.hashSync('admin123', 10), 'Super Administrator', 'admin', 'Administration')
    u.run('faculty@demo', bcrypt.hashSync('faculty123', 10), 'Demo Faculty', 'faculty', 'CSE')
    u.run('reviewer@demo', bcrypt.hashSync('review123', 10), 'Read-Only Viewer', 'reviewer', 'CSE')
  }

  // Ensure extended RBAC demo accounts exist non-destructively
  const extraUsers = [
    ['campus@demo', 'campus123', 'Campus Coordinator', 'campus_admin', 'CSE'],
    ['security@demo', 'security123', 'SOC Operator', 'security_operator', 'Security'],
    ['auditor@demo', 'auditor123', 'Compliance Auditor', 'auditor', 'Administration'],
  ]
  const insExtraUser = db.prepare('INSERT OR IGNORE INTO users(email,password,name,role,department,status) VALUES(?,?,?,?,?,?)')
  for (const [email, pass, name, role, dept] of extraUsers) {
    insExtraUser.run(email, bcrypt.hashSync(pass, 10), name, role, dept, 'active')
  }

  if (db.prepare('SELECT COUNT(*) c FROM subjects').get().c === 0) {
    const sb = db.prepare('INSERT INTO subjects(name,faculty,class) VALUES(?,?,?)')
    sb.run('Data Structures', 'Dr. Meenakshi R', 'CSE-A')
    sb.run('Operating Systems', 'Demo Faculty', 'CSE-A')
    sb.run('Database Management Systems', 'Prof. Suresh K', 'CSE-B')
    sb.run('Computer Networks', 'Dr. Anitha P', 'CSE-B')
  }

  // Ensure timetable entries exist based on subjects (non-destructive)
  if (db.prepare('SELECT COUNT(*) c FROM class_schedules').get().c === 0) {
    const subjectsList = db.prepare('SELECT * FROM subjects ORDER BY id ASC').all()
    const facultyUser = db.prepare("SELECT id, name FROM users WHERE role='faculty' LIMIT 1").get()
    const insSched = db.prepare(`
      INSERT INTO class_schedules(subject_id, class_name, department, faculty_user_id, faculty_name, room_id, day_of_week, start_time, end_time, period, active, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,1,?)
    `)
    const slots = [
      ['09:00', '09:50', 1],
      ['10:00', '10:50', 2],
      ['11:10', '12:00', 3],
      ['13:30', '14:20', 4],
      ['14:30', '15:20', 5],
      ['15:30', '16:20', 6],
    ]
    subjectsList.slice(0, 6).forEach((sb, idx) => {
      const slot = slots[idx % slots.length]
      insSched.run(
        sb.id,
        sb.class,
        'CSE',
        facultyUser ? facultyUser.id : null,
        sb.faculty || (facultyUser ? facultyUser.name : 'Faculty'),
        idx % 2 === 0 ? 1 : 2,
        'Mon-Fri',
        slot[0],
        slot[1],
        slot[2],
        now
      )
    })
  }

  // Seed default camera configs from env (never hardcoded credentials)
  const seedCamera = (role, defaults) => {
    const rawUrl = defaults.envUrl || `rtsp://USERNAME:PASSWORD@${defaults.ip}:${defaults.port}${defaults.path}`
    const parsed = parseRtspUrl(rawUrl)
    const encUrl = encryptText(rawUrl)
    const existingCfg = db.prepare('SELECT role FROM camera_configs WHERE role=?').get(role)
    if (!existingCfg) {
      db.prepare(`
        INSERT INTO camera_configs(
          role, name, ip_address, port, stream_path, rtsp_url_enc, has_credentials, enabled,
          management_ip, subnet_mask, gateway, transport, codec_preference, connect_timeout_ms, read_timeout_ms,
          updated_at, updated_by
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        role,
        defaults.name,
        parsed.valid ? parsed.ip : defaults.ip,
        parsed.valid ? parsed.port : defaults.port,
        parsed.valid ? parsed.streamPath : defaults.path,
        encUrl,
        parsed.valid && parsed.hasCredentials ? 1 : 0,
        1,
        defaults.managementIp,
        defaults.subnetMask,
        defaults.gateway,
        defaults.transport,
        defaults.codec,
        defaults.connectTimeoutMs,
        defaults.readTimeoutMs,
        now,
        'system_init'
      )
    }
    const existingCam = db.prepare('SELECT id FROM cameras WHERE camera_uid=?').get(role)
    if (!existingCam) {
      const isEntry = role === 'entry'
      db.prepare(`
        INSERT INTO cameras(
          camera_uid, name, management_ip, ip_address, port, stream_path, substream_path,
          protocol, rtsp_url_enc, has_credentials, codec, codec_preference, transport,
          connect_timeout_ms, read_timeout_ms, subnet_mask, gateway,
          campus_id, building_id, floor_id, room_id, physical_location, direction,
          role, enabled, attendance_eligible, recording_policy, created_at, updated_at, updated_by
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        role,
        defaults.name,
        defaults.managementIp,
        parsed.valid ? parsed.ip : defaults.ip,
        parsed.valid ? parsed.port : defaults.port,
        parsed.valid ? parsed.streamPath : defaults.path,
        '/stream2',
        'rtsp',
        encUrl,
        parsed.valid && parsed.hasCredentials ? 1 : 0,
        defaults.codec,
        defaults.codec,
        defaults.transport,
        defaults.connectTimeoutMs,
        defaults.readTimeoutMs,
        defaults.subnetMask,
        defaults.gateway,
        1, 1, 1, 1,
        isEntry ? 'Block A • Ground Floor • Main Entry Portal' : 'Block A • Ground Floor • Main Exit Portal',
        isEntry ? 'entry_inward' : 'exit_outward',
        role,
        1, 1, 'event', now, now, 'system_init'
      )
    }
  }

  seedCamera('entry', {
    name: process.env.ENTRY_CAMERA_NAME || 'Entry Camera',
    ip: process.env.ENTRY_CAMERA_IP || '172.33.15.101',
    port: Number(process.env.ENTRY_CAMERA_PORT || 554),
    path: process.env.ENTRY_CAMERA_PATH || '/stream1',
    envUrl: process.env.ENTRY_CAMERA_URL,
    managementIp: process.env.ENTRY_CAMERA_MANAGEMENT_IP || '192.168.1.227',
    subnetMask: process.env.ENTRY_CAMERA_SUBNET_MASK || '255.255.255.0',
    gateway: process.env.ENTRY_CAMERA_GATEWAY || '172.33.13.1',
    transport: process.env.ENTRY_CAMERA_TRANSPORT || 'tcp',
    codec: process.env.ENTRY_CAMERA_CODEC || 'auto',
    connectTimeoutMs: Number(process.env.RTSP_CONNECT_TIMEOUT_MS || 8000),
    readTimeoutMs: Number(process.env.RTSP_READ_TIMEOUT_MS || 5000),
  })
  seedCamera('exit', {
    name: process.env.EXIT_CAMERA_NAME || 'Exit Camera',
    ip: process.env.EXIT_CAMERA_IP || '172.33.15.102',
    port: Number(process.env.EXIT_CAMERA_PORT || 554),
    path: process.env.EXIT_CAMERA_PATH || '/stream1',
    envUrl: process.env.EXIT_CAMERA_URL,
    managementIp: process.env.EXIT_CAMERA_MANAGEMENT_IP || '192.168.1.244',
    subnetMask: process.env.EXIT_CAMERA_SUBNET_MASK || '255.255.255.0',
    gateway: process.env.EXIT_CAMERA_GATEWAY || '172.33.15.1',
    transport: process.env.EXIT_CAMERA_TRANSPORT || 'tcp',
    codec: process.env.ENTRY_CAMERA_CODEC || process.env.EXIT_CAMERA_CODEC || 'auto',
    connectTimeoutMs: Number(process.env.RTSP_CONNECT_TIMEOUT_MS || 8000),
    readTimeoutMs: Number(process.env.RTSP_READ_TIMEOUT_MS || 5000),
  })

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
    connection_profile: process.env.CONNECTION_PROFILE || 'low_latency',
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
