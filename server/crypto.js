const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const RUNTIME_SECRET_PATH = path.join(__dirname, '.runtime_secret')

function getOrCreateRuntimeSecret() {
  if (fs.existsSync(RUNTIME_SECRET_PATH)) {
    return fs.readFileSync(RUNTIME_SECRET_PATH, 'utf8').trim()
  }
  const secret = crypto.randomBytes(32).toString('hex')
  fs.writeFileSync(RUNTIME_SECRET_PATH, secret, { mode: 0o600 })
  return secret
}

const RUNTIME_FALLBACK = getOrCreateRuntimeSecret()

function getJwtSecret() {
  return process.env.JWT_SECRET || RUNTIME_FALLBACK
}

function getInternalSecret() {
  return process.env.INTERNAL_SERVICE_SECRET || crypto
    .createHmac('sha256', getJwtSecret())
    .update('videoattend-internal-service')
    .digest('hex')
}

function getEncryptionKey() {
  const raw = process.env.BIOMETRIC_ENCRYPTION_KEY || getJwtSecret()
  return crypto.createHash('sha256').update(raw).digest()
}

function encryptText(plaintext) {
  if (plaintext === null || plaintext === undefined) return null
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv)
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

function decryptText(payload) {
  if (!payload) return null
  const parts = String(payload).split(':')
  if (parts.length !== 3) return null
  try {
    const iv = Buffer.from(parts[0], 'base64')
    const tag = Buffer.from(parts[1], 'base64')
    const encrypted = Buffer.from(parts[2], 'base64')
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

function encryptJson(obj) {
  return encryptText(JSON.stringify(obj))
}

function decryptJson(payload) {
  const txt = decryptText(payload)
  if (!txt) return null
  try {
    return JSON.parse(txt)
  } catch {
    return null
  }
}

function maskRtspUrl(rawUrl) {
  if (!rawUrl) return ''
  try {
    return String(rawUrl).replace(/(rtsp:\/\/)([^:@/\s]+):([^@/\s]*)@/gi, '$1****:****@')
  } catch {
    return 'rtsp://****'
  }
}

function maskSecretsInText(text) {
  if (!text) return ''
  return String(text).replace(/rtsp:\/\/([^:@/\s]+):([^@/\s]*)@/gi, 'rtsp://****:****@')
}

function isPlaceholderCredentials(username, password) {
  const u = (username || '').toUpperCase()
  const p = (password || '').toUpperCase()
  if (!username && !password) return false
  return (
    u === 'USERNAME' ||
    u === 'USER' ||
    p === 'PASSWORD' ||
    p === 'PASS'
  )
}

function parseRtspUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'RTSP URL is required' }
  }
  const trimmed = rawUrl.trim()
  if (!/^rtsp:\/\//i.test(trimmed)) {
    return { valid: false, error: 'URL must start with rtsp://' }
  }
  try {
    const parsed = new URL(trimmed)
    if (!parsed.hostname) {
      return { valid: false, error: 'Camera IP or hostname is missing' }
    }
    const username = decodeURIComponent(parsed.username || '')
    const password = decodeURIComponent(parsed.password || '')
    const hasCredentials = Boolean(username && password) && !isPlaceholderCredentials(username, password)
    return {
      valid: true,
      ip: parsed.hostname,
      port: Number(parsed.port || 554),
      streamPath: parsed.pathname + (parsed.search || ''),
      hasCredentials,
      hasPlaceholderCredentials: isPlaceholderCredentials(username, password),
      maskedUrl: maskRtspUrl(trimmed),
    }
  } catch {
    return { valid: false, error: 'Malformed RTSP URL' }
  }
}

module.exports = {
  getJwtSecret,
  getInternalSecret,
  encryptText,
  decryptText,
  encryptJson,
  decryptJson,
  maskRtspUrl,
  maskSecretsInText,
  parseRtspUrl,
}
