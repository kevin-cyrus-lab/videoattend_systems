const fs = require('fs')
const path = require('path')
const { decryptJson, decryptText, encryptJson, maskSecretsInText } = require('./crypto')

const AI_BASE_URL = () => process.env.AI_SERVER_URL || `http://127.0.0.1:${process.env.AI_PORT || 5050}`

async function aiFetch(endpoint, options = {}) {
  const url = `${AI_BASE_URL()}${endpoint}`
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs || 6000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    })
    const text = await resp.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { raw: text }
    }
    return { ok: resp.ok, status: resp.status, data }
  } catch (err) {
    const rawMsg = err?.cause?.code || err?.message || 'AI server unreachable'
    const base = AI_BASE_URL()
    const friendly =
      rawMsg === 'fetch failed' || rawMsg === 'ECONNREFUSED' || String(rawMsg).includes('ECONNREFUSED')
        ? `AI Engine unreachable at ${base} (connection refused). Ensure the Python AI server is running or set AI_SERVER_URL to your reachable campus AI URL.`
        : err?.name === 'AbortError'
          ? `AI Engine request timed out (${timeoutMs}ms) at ${base}.`
          : maskSecretsInText(err.message || 'AI server unreachable')
    return {
      ok: false,
      status: 503,
      data: { ok: false, error: friendly },
    }
  } finally {
    clearTimeout(timer)
  }
}

async function getAiStatus() {
  return aiFetch('/status', { method: 'GET', timeoutMs: 2500 })
}

async function pushSettingsToAi(db, internalSecret) {
  const rows = db.prepare('SELECT key, value FROM system_settings').all()
  const payload = { internal_secret: internalSecret }
  for (const r of rows) {
    payload[r.key] = r.value
  }
  return aiFetch('/internal/settings', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

async function bootstrapMissingTemplatesFromPhotos(db) {
  // Non-destructively convert existing student photos into encrypted biometric templates if none exist yet
  const students = db.prepare(`
    SELECT s.roll, s.student_id, s.reg_no, s.name, s.photo
    FROM students s
    WHERE s.active = 1 AND s.photo IS NOT NULL AND s.consent_status != 'revoked'
      AND NOT EXISTS (SELECT 1 FROM biometric_templates bt WHERE bt.student_roll = s.roll)
  `).all()

  if (!students.length) return { bootstrapped: 0 }

  let bootstrapped = 0
  const photosDir = process.env.DATA_DIR
    ? path.join(process.env.DATA_DIR, 'uploads', 'photos')
    : path.join(__dirname, 'uploads', 'photos')
  const ins = db.prepare(`
    INSERT INTO biometric_templates(
      student_roll, sample_label, embedding_enc, quality_score,
      blur_score, luma_score, face_size, created_at, created_by
    ) VALUES(?,?,?,?,?,?,?,?,?)
  `)

  for (const st of students) {
    const photoPath = path.join(photosDir, st.photo)
    if (!fs.existsSync(photoPath)) continue
    try {
      const b64 = fs.readFileSync(photoPath).toString('base64')
      const res = await aiFetch('/internal/extract-embedding', {
        method: 'POST',
        body: JSON.stringify({ image: b64, exclude_roll: st.roll }),
        timeoutMs: 8000,
      })
      if (res.ok && res.data && res.data.embedding) {
        ins.run(
          st.roll,
          'migrated_profile_photo',
          encryptJson(res.data.embedding),
          res.data.quality_score || 0,
          res.data.blur_score || 0,
          res.data.luma_score || 0,
          res.data.face_size || 0,
          new Date().toISOString(),
          'system_migration'
        )
        db.prepare('UPDATE students SET biometric_count = (SELECT COUNT(*) FROM biometric_templates WHERE student_roll=?) WHERE roll=?')
          .run(st.roll, st.roll)
        bootstrapped++
      }
    } catch {
      // Skip unreadable photos cleanly
    }
  }
  return { bootstrapped }
}

async function pushTemplatesToAi(db) {
  await bootstrapMissingTemplatesFromPhotos(db)

  const students = db.prepare(`
    SELECT roll, student_id, reg_no, name, photo
    FROM students
    WHERE active = 1 AND consent_status != 'revoked'
    ORDER BY roll
  `).all()

  const templatesByRoll = new Map()
  const allTemplates = db.prepare('SELECT student_roll, embedding_enc FROM biometric_templates').all()
  for (const row of allTemplates) {
    const vec = decryptJson(row.embedding_enc)
    if (Array.isArray(vec) && vec.length > 0) {
      if (!templatesByRoll.has(row.student_roll)) templatesByRoll.set(row.student_roll, [])
      templatesByRoll.get(row.student_roll).push(vec)
    }
  }

  const payload = []
  for (const s of students) {
    const embeddings = templatesByRoll.get(s.roll) || []
    if (embeddings.length > 0) {
      payload.push({
        roll: s.roll,
        student_id: s.student_id || '',
        reg_no: s.reg_no || '',
        name: s.name,
        embeddings,
      })
    }
  }

  // Also keep legacy students_cache.json synchronized (skip during isolated unit tests)
  if (process.env.DISABLE_CACHE_SYNC !== '1') {
    try {
      const cacheStudents = db.prepare('SELECT roll,student_id,reg_no,name,photo FROM students WHERE active=1 AND photo IS NOT NULL').all()
      if (cacheStudents.length > 0) {
        const aiDir = path.join(__dirname, '..', 'ai')
        fs.mkdirSync(aiDir, { recursive: true })
        fs.writeFileSync(path.join(aiDir, 'students_cache.json'), JSON.stringify(cacheStudents))
      }
    } catch {
      // Non-fatal
    }
  }

  return aiFetch('/internal/templates', {
    method: 'POST',
    body: JSON.stringify({ students: payload }),
    timeoutMs: 10000,
  })
}

function buildAiCamPayload(camRow) {
  const camUid = camRow.camera_uid || camRow.role
  return {
    camera_uid: camUid,
    role: camRow.role || camUid,
    name: camRow.name,
    ip_address: camRow.ip_address,
    rtsp_url: decryptText(camRow.rtsp_url_enc) || '',
    substream_url: camRow.substream_url_enc ? (decryptText(camRow.substream_url_enc) || '') : '',
    enabled: Boolean(camRow.enabled),
    zone: camRow.zone_json ? JSON.parse(camRow.zone_json) : null,
    management_ip: camRow.management_ip || '',
    subnet_mask: camRow.subnet_mask || '255.255.255.0',
    gateway: camRow.gateway || '',
    transport: camRow.transport || 'tcp',
    codec_preference: camRow.codec_preference || 'auto',
    connect_timeout_ms: Number(camRow.connect_timeout_ms || 8000),
    read_timeout_ms: Number(camRow.read_timeout_ms || 5000),
    connection_profile: camRow.connection_profile || '',
  }
}

async function pushCameraConfigToAi(camRow) {
  if (!camRow) return { ok: false }
  const camUid = camRow.camera_uid || camRow.role
  return aiFetch(`/camera/${encodeURIComponent(camUid)}/configure`, {
    method: 'POST',
    body: JSON.stringify(buildAiCamPayload(camRow)),
  })
}

async function pushAllCamerasToAi(db) {
  let cams = []
  try {
    cams = db.prepare('SELECT * FROM cameras ORDER BY id ASC').all()
  } catch {
    cams = db.prepare('SELECT * FROM camera_configs').all()
  }
  if (!cams.length) {
    cams = db.prepare('SELECT * FROM camera_configs').all()
  }
  return aiFetch('/internal/cameras/sync', {
    method: 'POST',
    body: JSON.stringify({ cameras: cams.map(buildAiCamPayload) }),
  })
}

async function syncAllToAi(db, internalSecret) {
  const sRes = await pushSettingsToAi(db, internalSecret)
  if (!sRes.ok) return sRes
  await pushAllCamerasToAi(db)
  return pushTemplatesToAi(db)
}

module.exports = {
  AI_BASE_URL,
  aiFetch,
  getAiStatus,
  pushSettingsToAi,
  pushTemplatesToAi,
  pushCameraConfigToAi,
  pushAllCamerasToAi,
  syncAllToAi,
}
