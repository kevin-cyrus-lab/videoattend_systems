const http = require('http')
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '..', '.env') })
require('dotenv').config({ path: path.join(__dirname, '.env') })

const { WebSocketServer } = require('ws')
const jwt = require('jsonwebtoken')

const { createDatabase } = require('./db')
const { getJwtSecret, getInternalSecret } = require('./crypto')
const { syncAllToAi } = require('./aiClient')
const { purgeExpiredUnknowns, addSystemLog } = require('./attendanceService')
const { createApp } = require('./serverApp')

const PORT = Number(process.env.PORT || 3000)
const db = createDatabase()
const JWT_SECRET = getJwtSecret()
const INTERNAL_SECRET = getInternalSecret()

const clients = new Set()
function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload, ts: new Date().toISOString() })
  for (const ws of clients) {
    if (ws.readyState === 1) {
      try {
        ws.send(msg)
      } catch {
        // Ignore dead socket
      }
    }
  }
}

const app = createApp(db, { broadcast })
const server = http.createServer(app)

const wss = new WebSocketServer({ server, path: '/ws' })
wss.on('connection', (ws, req) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`)
    const token = url.searchParams.get('token')
    if (!token) {
      ws.close(1008, 'Auth required')
      return
    }
    jwt.verify(token, JWT_SECRET)
    clients.add(ws)
    ws.send(JSON.stringify({ type: 'connected', ts: new Date().toISOString() }))
    ws.on('close', () => clients.delete(ws))
  } catch {
    ws.close(1008, 'Invalid token')
  }
})

server.listen(PORT, () => {
  console.log(`VideoAttend Backend running on http://localhost:${PORT}`)
  addSystemLog(db, 'info', 'backend', `Backend started on port ${PORT}`)

  // Initial sync with AI server (retry once after 4s if bundled AI is still booting in container)
  const attemptInitialSync = (retry = true) => {
    syncAllToAi(db, INTERNAL_SECRET).then((r) => {
      if (r.ok) {
        console.log(`AI sync complete: ${r.data?.loaded_students || 0} students, ${r.data?.loaded_templates || 0} templates`)
      } else if (retry) {
        console.log('AI server still booting; retrying sync in 4s...')
        setTimeout(() => attemptInitialSync(false), 4000)
      } else {
        console.log('AI server not ready at startup; will sync on camera/AI actions.')
      }
    })
  }
  attemptInitialSync(true)
})

// Periodic retention cleanup (every 15 minutes)
const cleanupTimer = setInterval(() => {
  const purged = purgeExpiredUnknowns(db)
  if (purged > 0) {
    addSystemLog(db, 'info', 'retention', `Purged ${purged} expired unknown detection record(s)`)
  }
}, 15 * 60 * 1000)

function shutdown() {
  clearInterval(cleanupTimer)
  wss.close()
  server.close(() => {
    db.close()
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
