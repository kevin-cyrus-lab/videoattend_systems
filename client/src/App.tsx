import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CalendarClock,
  Camera,
  ClipboardList,
  LayoutDashboard,
  LogOut,
  Settings,
  ShieldCheck,
  Users,
} from 'lucide-react'
import './App.css'
import { apiFetch, formatCampusTime, getStreamTicket, useRealtimeSocket } from './api'
import type { CameraConfigItem, OverviewResponse, User } from './types'
import OverviewPage from './pages/OverviewPage'
import CamerasPage from './pages/CamerasPage'
import AttendancePage from './pages/AttendancePage'
import StudentsPage from './pages/StudentsPage'
import UnknownsPage from './pages/UnknownsPage'
import AnalyticsPage from './pages/AnalyticsPage'
import SessionsPage from './pages/SessionsPage'
import SystemHealthPage from './pages/SystemHealthPage'
import SettingsPage from './pages/SettingsPage'

const NAV_ITEMS = [
  { id: 'Overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'Live Cameras', label: 'Live Cameras', icon: Camera },
  { id: 'Attendance', label: 'Attendance', icon: ClipboardList },
  { id: 'Students', label: 'Students', icon: Users },
  { id: 'Unknown People', label: 'Unknown People', icon: AlertTriangle },
  { id: 'Analytics', label: 'Analytics', icon: BarChart3 },
  { id: 'Sessions', label: 'Sessions', icon: CalendarClock },
  { id: 'System Health', label: 'System Health', icon: Activity },
  { id: 'Settings', label: 'Settings', icon: Settings },
]

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem('va_token') || '')
  const [user, setUser] = useState<User | null>(() => {
    try {
      const raw = sessionStorage.getItem('va_user')
      return raw ? (JSON.parse(raw) as User) : null
    } catch {
      return null
    }
  })
  const [email, setEmail] = useState('admin@demo')
  const [password, setPassword] = useState('admin123')
  const [authError, setAuthError] = useState('')
  const [page, setPage] = useState('Overview')

  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [cameras, setCameras] = useState<CameraConfigItem[]>([])
  const [ticket, setTicket] = useState('')
  const [refreshTick, setRefreshTick] = useState(0)
  const [clock, setClock] = useState(() => new Date().toISOString())

  const timezone = overview?.timezone || 'Asia/Kolkata'

  const loadCoreState = useCallback(async () => {
    if (!token) return
    try {
      const [ov, camRes] = await Promise.all([
        apiFetch<OverviewResponse>('/overview', token),
        apiFetch<{ cameras: CameraConfigItem[] }>('/cameras', token),
      ])
      setOverview(ov)
      setCameras(camRes.cameras || [])
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (msg.includes('Authentication')) {
        setToken('')
        setUser(null)
        sessionStorage.removeItem('va_token')
        sessionStorage.removeItem('va_user')
      }
    }
  }, [token])

  useEffect(() => {
    const t = setInterval(() => setClock(new Date().toISOString()), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!token) return
    const initTimer = setTimeout(() => {
      void loadCoreState()
      void getStreamTicket(token).then(setTicket).catch(() => {})
    }, 0)
    const ticketTimer = setInterval(() => {
      void getStreamTicket(token).then(setTicket).catch(() => {})
    }, 10 * 60 * 1000)
    const pollTimer = setInterval(() => {
      void loadCoreState()
    }, 6000)
    return () => {
      clearTimeout(initTimer)
      clearInterval(ticketTimer)
      clearInterval(pollTimer)
    }
  }, [token, loadCoreState])

  const wsConnected = useRealtimeSocket(token, (msg) => {
    if (msg.type === 'connected') {
      void loadCoreState()
      setRefreshTick((t) => t + 1)
      return
    }
    if (['attendance_update', 'unknown_update', 'session_update', 'camera_update'].includes(msg.type)) {
      void loadCoreState()
      setRefreshTick((t) => t + 1)
    }
  })

  async function login(e?: React.FormEvent) {
    if (e) e.preventDefault()
    setAuthError('')
    try {
      const d = await apiFetch<{ token: string; user: User }>('/login', '', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      })
      setToken(d.token)
      setUser(d.user)
      sessionStorage.setItem('va_token', d.token)
      sessionStorage.setItem('va_user', JSON.stringify(d.user))
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to reach backend server')
    }
  }

  function logout() {
    setToken('')
    setUser(null)
    setOverview(null)
    sessionStorage.removeItem('va_token')
    sessionStorage.removeItem('va_user')
  }

  if (!user || !token) {
    return (
      <div className="login-shell">
        <form className="login-card" onSubmit={login}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
            <div className="brand-mark"><ShieldCheck size={18} /></div>
            <div>
              <div style={{ fontSize: 17, fontWeight: 800, color: 'var(--text)' }}>CampusVision Attendance</div>
              <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>Dual-Camera Gate Recognition Portal</div>
            </div>
          </div>
          <label className="field-label">Email</label>
          <input value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          <label className="field-label">Password</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          {authError && <div style={{ color: 'var(--rose)', fontSize: 12, marginTop: 8 }}>{authError}</div>}
          <button type="submit" className="btn btn-primary" style={{ width: '100%', marginTop: 16, padding: '10px 14px' }}>
            Sign In to Console
          </button>
          <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)', fontSize: 11, color: 'var(--dim)' }}>
            <div>Admin: <span className="mono">admin@demo / admin123</span></div>
            <div>Operator: <span className="mono">faculty@demo / faculty123</span></div>
            <div>Read-Only: <span className="mono">reviewer@demo / review123</span></div>
          </div>
        </form>
      </div>
    )
  }

  const isAdmin = user.role === 'admin'
  const canOperate = user.role === 'admin' || user.role === 'faculty'
  const aiOnline = Boolean(overview?.ai?.online)
  const entryStatus = cameras.find((c) => c.role === 'entry')?.live?.status || 'disconnected'
  const exitStatus = cameras.find((c) => c.role === 'exit')?.live?.status || 'disconnected'

  return (
    <div className="app-shell">
      <header className="header-bar">
        <div className="topbar">
          <div className="topbar-left">
            <div className="brand-inline">
              <div className="brand-mark"><ShieldCheck size={17} /></div>
              <div>
                <div style={{ fontWeight: 800, fontSize: 15, color: 'var(--text)', lineHeight: 1.15 }}>CampusVision</div>
                <div style={{ fontSize: 10.5, color: 'var(--dim)' }}>Two-Camera Attendance Operations</div>
              </div>
            </div>

            {overview?.activeSession ? (
              <span className="badge badge-ok">
                Active: {overview.activeSession.subject || overview.activeSession.session_name} · P{overview.activeSession.period}
              </span>
            ) : (
              <span className="badge badge-warn">No Active Session</span>
            )}
            {overview?.testModeEnabled && <span className="badge badge-info">TEST MODE</span>}
          </div>

          <div className="topbar-right">
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              {formatCampusTime(clock, timezone)} ({timezone})
            </span>
            <span className={`badge ${wsConnected ? 'badge-ok' : 'badge-warn'}`}>
              {wsConnected ? 'Live Sync' : 'Reconnecting'}
            </span>
            <span className={`badge ${aiOnline ? 'badge-ok' : 'badge-err'}`}>
              AI: {aiOnline ? 'Online' : 'Offline'}
            </span>
            <span className={`badge ${entryStatus === 'connected' || entryStatus === 'test_mode' ? 'badge-ok' : 'badge-neutral'}`}>
              IN: {entryStatus}
            </span>
            <span className={`badge ${exitStatus === 'connected' || exitStatus === 'test_mode' ? 'badge-ok' : 'badge-neutral'}`}>
              OUT: {exitStatus}
            </span>
            <span style={{ fontSize: 12, color: 'var(--muted)', paddingLeft: 4 }}>
              <strong>{user.name}</strong> ({user.role})
            </span>
            <button className="btn btn-sm" onClick={logout} title="Sign Out">
              <LogOut size={13} /> Sign Out
            </button>
          </div>
        </div>

        <div className="nav-ribbon-wrap">
          <nav className="nav-ribbon">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon
              return (
                <button
                  key={item.id}
                  className={`nav-pill ${page === item.id ? 'active' : ''}`}
                  onClick={() => setPage(item.id)}
                >
                  <Icon size={14} />
                  <span>{item.label}</span>
                </button>
              )
            })}
          </nav>
        </div>
      </header>

      <div className="main-area">
        <main className="content">
          {page === 'Overview' && (
            <OverviewPage overview={overview} ticket={ticket} timezone={timezone} onNavigate={setPage} />
          )}
          {page === 'Live Cameras' && (
            <CamerasPage
              token={token}
              cameras={cameras}
              activeSession={overview?.activeSession || null}
              ticket={ticket}
              timezone={timezone}
              canControl={canOperate}
              onRefresh={() => { void loadCoreState() }}
              onNavigate={setPage}
            />
          )}
          {page === 'Attendance' && (
            <AttendancePage token={token} timezone={timezone} canReview={canOperate} refreshTick={refreshTick} />
          )}
          {page === 'Students' && <StudentsPage token={token} isAdmin={isAdmin} />}
          {page === 'Unknown People' && (
            <UnknownsPage token={token} ticket={ticket} timezone={timezone} canReview={canOperate} refreshTick={refreshTick} />
          )}
          {page === 'Analytics' && <AnalyticsPage token={token} refreshTick={refreshTick} />}
          {page === 'Sessions' && (
            <SessionsPage
              token={token}
              timezone={timezone}
              canManage={canOperate}
              refreshTick={refreshTick}
              onSessionChange={() => {
                void loadCoreState()
                setRefreshTick((t) => t + 1)
              }}
            />
          )}
          {page === 'System Health' && <SystemHealthPage token={token} timezone={timezone} />}
          {page === 'Settings' && (
            <SettingsPage
              token={token}
              isAdmin={isAdmin}
              cameras={cameras}
              onUpdated={() => {
                void loadCoreState()
                setRefreshTick((t) => t + 1)
              }}
            />
          )}
        </main>
      </div>
    </div>
  )
}
