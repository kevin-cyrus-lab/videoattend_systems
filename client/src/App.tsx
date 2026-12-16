import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  BarChart3,
  CalendarClock,
  Camera,
  ClipboardCheck,
  ClipboardList,
  Film,
  FolderKanban,
  LayoutDashboard,
  LogOut,
  MapPin,
  Menu,
  Radio,
  Settings,
  ShieldCheck,
  Smartphone,
  Sliders,
  UserCog,
  Users,
  Video,
} from 'lucide-react'
import './App.css'
import { apiFetch, formatCampusTime, getStreamTicket, hasPerm, useRealtimeSocket } from './api'
import type { CameraConfigItem, OverviewResponse, User } from './types'
import OverviewPage from './pages/OverviewPage'
import LiveWallPage from './pages/LiveWallPage'
import CamerasPage from './pages/CamerasPage'
import CameraGroupsPage from './pages/CameraGroupsPage'
import CampusMapPage from './pages/CampusMapPage'
import AttendancePage from './pages/AttendancePage'
import ReviewQueuePage from './pages/ReviewQueuePage'
import StaffVerificationPage from './pages/StaffVerificationPage'
import EventsPage from './pages/EventsPage'
import RecordingsPage from './pages/RecordingsPage'
import AnalyticsPage from './pages/AnalyticsPage'
import SessionsPage from './pages/SessionsPage'
import StudentsPage from './pages/StudentsPage'
import SystemHealthPage from './pages/SystemHealthPage'
import UserManagementPage from './pages/UserManagementPage'
import SettingsPage from './pages/SettingsPage'
import MobileStaffPortal from './pages/MobileStaffPortal'

type NavSection = {
  group: string
  items: Array<{ id: string; label: string; icon: React.ComponentType<{ size?: number }>; perm?: string }>
}

const NAV_SECTIONS: NavSection[] = [
  {
    group: 'Control Centre',
    items: [
      { id: 'Overview', label: 'Overview', icon: LayoutDashboard },
      { id: 'Live Cameras', label: 'Live Cameras', icon: Camera, perm: 'cameras:view' },
      { id: 'Camera Management', label: 'Camera Management', icon: Sliders, perm: 'cameras:view' },
      { id: 'Camera Groups', label: 'Camera Groups', icon: FolderKanban, perm: 'cameras:view' },
      { id: 'Campus Map', label: 'Campus Map', icon: MapPin, perm: 'cameras:view' },
    ],
  },
  {
    group: 'Attendance & Evidence',
    items: [
      { id: 'Attendance', label: 'Attendance', icon: ClipboardList, perm: 'attendance:view' },
      { id: 'Review Queue', label: 'Review Queue', icon: ClipboardCheck, perm: 'attendance:view' },
      { id: 'Staff Verification', label: 'Staff Verification', icon: Video },
      { id: 'Events', label: 'Events & Unknowns', icon: Radio, perm: 'attendance:view' },
      { id: 'Recordings', label: 'Recordings', icon: Film, perm: 'recordings:view' },
      { id: 'Sessions', label: 'Sessions', icon: CalendarClock },
      { id: 'Students', label: 'Students', icon: Users },
    ],
  },
  {
    group: 'Operations & Governance',
    items: [
      { id: 'Analytics', label: 'Analytics', icon: BarChart3, perm: 'analytics:view' },
      { id: 'System Health', label: 'System Health', icon: Activity, perm: 'health:view' },
      { id: 'User Management', label: 'User Management', icon: UserCog, perm: 'users:manage' },
      { id: 'Settings', label: 'Settings', icon: Settings },
    ],
  },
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
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [portalMode, setPortalMode] = useState<'auto' | 'desktop' | 'mobile'>('auto')
  const [isNarrowScreen, setIsNarrowScreen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  )

  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [cameras, setCameras] = useState<CameraConfigItem[]>([])
  const [ticket, setTicket] = useState('')
  const [refreshTick, setRefreshTick] = useState(0)
  const [clock, setClock] = useState(() => new Date().toISOString())

  const timezone = overview?.timezone || 'Asia/Kolkata'

  useEffect(() => {
    const onResize = () => setIsNarrowScreen(window.innerWidth < 768)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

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
    if (
      [
        'attendance_update',
        'unknown_update',
        'session_update',
        'camera_update',
        'staff_verification_update',
        'review_case_update',
      ].includes(msg.type)
    ) {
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
            <div className="brand-mark"><ShieldCheck size={17} /></div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700, color: '#f8fafc' }}>CampusVision Operations</div>
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>Multi-Camera VMS &amp; AI Attendance Control</div>
            </div>
          </div>
          <label className="field-label">Email</label>
          <input value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          <label className="field-label">Password</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          {authError && <div style={{ color: '#f87171', fontSize: 12, marginTop: 8 }}>{authError}</div>}
          <button type="submit" className="btn btn-primary" style={{ width: '100%', marginTop: 16, padding: '10px 14px' }}>
            Authenticate Session
          </button>
          <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)', fontSize: 11, color: 'var(--muted)', display: 'grid', gap: 3 }}>
            <div>Super Admin: <span className="mono">admin@demo / admin123</span></div>
            <div>Campus Admin: <span className="mono">campus@demo / campus123</span></div>
            <div>Security Ops: <span className="mono">security@demo / security123</span></div>
            <div>Faculty / Mobile: <span className="mono">faculty@demo / faculty123</span></div>
            <div>Auditor: <span className="mono">auditor@demo / auditor123</span></div>
            <div>Viewer: <span className="mono">reviewer@demo / review123</span></div>
          </div>
        </form>
      </div>
    )
  }

  // Render dedicated phone-first Mobile Staff Portal automatically on phones for Faculty or when toggled cleanly
  const useMobilePortal = portalMode === 'mobile' || (portalMode === 'auto' && isNarrowScreen && user.role === 'faculty')
  if (useMobilePortal) {
    return (
      <MobileStaffPortal
        token={token}
        user={user}
        ticket={ticket}
        timezone={timezone}
        onLogout={logout}
        onSwitchToDesktop={() => setPortalMode('desktop')}
      />
    )
  }

  const isAdmin = ['admin', 'super_admin', 'campus_admin'].includes(user.role)
  const canOperate = ['admin', 'super_admin', 'campus_admin', 'security_operator', 'faculty', 'attendance_reviewer'].includes(user.role)
  const aiOnline = Boolean(overview?.ai?.online)
  const onlineCamCount = overview?.campusStats?.onlineCameras ?? cameras.filter((c) => c.live?.status === 'connected').length
  const openReviewCount = overview?.campusStats?.openReviewCases ?? 0

  return (
    <div className="ctrl-shell">
      {/* Persistent Dark Control-Room Sidebar */}
      <aside className={`ctrl-sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="ctrl-sidebar-brand">
          <div className="brand-mark"><ShieldCheck size={17} /></div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: '#f8fafc', lineHeight: 1.1 }}>CampusVision</div>
            <div style={{ fontSize: 10, color: 'var(--dim)' }}>Enterprise VMS &amp; Attendance</div>
          </div>
        </div>

        <div className="ctrl-nav-scroll">
          {NAV_SECTIONS.map((sec) => {
            const visibleItems = sec.items.filter((it) => !it.perm || hasPerm(user, it.perm) || isAdmin)
            if (visibleItems.length === 0) return null
            return (
              <div key={sec.group}>
                <div className="ctrl-nav-group-label">{sec.group}</div>
                {visibleItems.map((it) => {
                  const Icon = it.icon
                  const badgeCount = it.id === 'Review Queue' ? openReviewCount : 0
                  return (
                    <button
                      key={it.id}
                      className={`ctrl-nav-btn ${page === it.id ? 'active' : ''}`}
                      onClick={() => {
                        setPage(it.id)
                        setSidebarOpen(false)
                      }}
                    >
                      <span className="ctrl-nav-left">
                        <Icon size={14} />
                        <span>{it.label}</span>
                      </span>
                      {badgeCount > 0 && <span className="ctrl-nav-count mono">{badgeCount}</span>}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>

        <div className="ctrl-sidebar-footer">
          <div className="ctrl-status-box">
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ color: 'var(--muted)' }}>AI Vision Engine</span>
              <span className="mono" style={{ color: aiOnline ? '#34d399' : '#f87171', fontWeight: 600 }}>
                {aiOnline ? 'ONLINE' : 'OFFLINE'}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--muted)' }}>Camera Nodes</span>
              <span className="mono" style={{ fontWeight: 600 }}>{onlineCamCount}/{cameras.length}</span>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{user.name}</div>
              <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{user.role}</div>
            </div>
            <button className="btn btn-sm" onClick={logout} title="Sign Out">
              <LogOut size={12} />
            </button>
          </div>
          <button
            className="btn btn-sm"
            style={{ width: '100%' }}
            onClick={() => setPortalMode('mobile')}
            title="Switch to Phone-First Staff Verification Portal"
          >
            <Smartphone size={12} /> Mobile Staff Portal
          </button>
        </div>
      </aside>

      {/* Main Operations Area */}
      <div className="ctrl-main">
        <header className="ctrl-topbar">
          <div className="topbar-left">
            <button className="btn btn-sm mobile-menu-toggle" onClick={() => setSidebarOpen((v) => !v)}>
              <Menu size={14} />
            </button>
            <strong style={{ fontSize: 14, color: '#f8fafc' }}>{page}</strong>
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
            <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
              {formatCampusTime(clock, timezone)} ({timezone})
            </span>
            <span className={`badge ${wsConnected ? 'badge-ok' : 'badge-warn'}`}>
              {wsConnected ? 'Live Sync' : 'Reconnecting'}
            </span>
            {openReviewCount > 0 && (
              <button className="badge badge-warn" style={{ cursor: 'pointer' }} onClick={() => setPage('Review Queue')}>
                {openReviewCount} Open Review(s)
              </button>
            )}
          </div>
        </header>

        <main className="main-scroll">
          {page === 'Overview' && (
            <OverviewPage overview={overview} ticket={ticket} timezone={timezone} onNavigate={setPage} />
          )}
          {page === 'Live Cameras' && (
            <LiveWallPage
              token={token}
              user={user}
              ticket={ticket}
              timezone={timezone}
              cameras={cameras}
              onRefresh={() => { void loadCoreState() }}
              onOpenManageCameras={() => setPage('Camera Management')}
            />
          )}
          {page === 'Camera Management' && (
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
          {page === 'Camera Groups' && <CameraGroupsPage token={token} user={user} cameras={cameras} />}
          {page === 'Campus Map' && (
            <CampusMapPage token={token} user={user} onSelectBuildingCameras={() => setPage('Live Cameras')} />
          )}
          {page === 'Attendance' && (
            <AttendancePage token={token} timezone={timezone} canReview={canOperate} refreshTick={refreshTick} />
          )}
          {page === 'Review Queue' && (
            <ReviewQueuePage
              token={token}
              user={user}
              ticket={ticket}
              timezone={timezone}
              onRefresh={() => {
                void loadCoreState()
                setRefreshTick((t) => t + 1)
              }}
            />
          )}
          {page === 'Staff Verification' && (
            <StaffVerificationPage token={token} user={user} ticket={ticket} timezone={timezone} />
          )}
          {page === 'Events' && (
            <EventsPage
              token={token}
              user={user}
              ticket={ticket}
              timezone={timezone}
              overview={overview}
              refreshTick={refreshTick}
              onRefresh={() => { void loadCoreState() }}
            />
          )}
          {page === 'Recordings' && (
            <RecordingsPage token={token} user={user} ticket={ticket} timezone={timezone} cameras={cameras} />
          )}
          {page === 'Students' && <StudentsPage token={token} isAdmin={isAdmin} />}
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
          {page === 'User Management' && <UserManagementPage token={token} user={user} timezone={timezone} />}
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
