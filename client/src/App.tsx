import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  CalendarClock,
  Camera,
  ClipboardCheck,
  ClipboardList,
  Film,
  FolderKanban,
  Keyboard,
  LayoutDashboard,
  LogOut,
  MapPin,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sliders,
  Smartphone,
  UserCog,
  Users,
  Video,
} from 'lucide-react'
import './App.css'
import { apiFetch, formatCampusTime, getStreamTicket, hasPerm, useRealtimeSocket } from './api'
import { CampusClock, ModalDialog } from './components/ui'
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
import UnknownsPage from './pages/UnknownsPage'
import SystemHealthPage from './pages/SystemHealthPage'
import UserManagementPage from './pages/UserManagementPage'
import SettingsPage from './pages/SettingsPage'
import MobileStaffPortal from './pages/MobileStaffPortal'

type NavSection = {
  group: string
  items: Array<{ id: string; label: string; icon: React.ComponentType<{ size?: number }>; perm?: string }>
}

type NotificationItem = {
  id: number
  entity_uid?: string
  severity: 'error' | 'warn' | 'info' | string
  title: string
  message: string
  link_page?: string
  created_at: string
}

const NAV_SECTIONS: NavSection[] = [
  {
    group: 'Operations',
    items: [
      { id: 'Overview', label: 'Overview', icon: LayoutDashboard },
      { id: 'Live Cameras', label: 'Live Cameras', icon: Camera, perm: 'cameras:view' },
      { id: 'Camera Management', label: 'Camera Management', icon: Sliders, perm: 'cameras:view' },
      { id: 'Camera Groups', label: 'Camera Groups', icon: FolderKanban, perm: 'cameras:view' },
      { id: 'Campus Map', label: 'Campus Map', icon: MapPin, perm: 'cameras:view' },
    ],
  },
  {
    group: 'Attendance',
    items: [
      { id: 'Attendance', label: 'Attendance', icon: ClipboardList, perm: 'attendance:view' },
      { id: 'Students', label: 'Students', icon: Users },
      { id: 'Unknown People', label: 'Unknown People', icon: AlertTriangle, perm: 'attendance:view' },
      { id: 'Review Queue', label: 'Review Queue', icon: ClipboardCheck, perm: 'attendance:view' },
      { id: 'Staff Verification', label: 'Staff Verification', icon: Video },
      { id: 'Sessions', label: 'Sessions', icon: CalendarClock },
    ],
  },
  {
    group: 'Investigation',
    items: [
      { id: 'Events', label: 'Events', icon: Radio, perm: 'attendance:view' },
      { id: 'Recordings', label: 'Recordings', icon: Film, perm: 'recordings:view' },
    ],
  },
  {
    group: 'Management',
    items: [
      { id: 'Analytics', label: 'Analytics', icon: BarChart3, perm: 'analytics:view' },
      { id: 'User Management', label: 'User Management', icon: UserCog, perm: 'users:manage' },
      { id: 'System Health', label: 'System Health', icon: Activity, perm: 'health:view' },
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [portalMode, setPortalMode] = useState<'auto' | 'desktop' | 'mobile'>('auto')
  const [isNarrowScreen, setIsNarrowScreen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  )

  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [cameras, setCameras] = useState<CameraConfigItem[]>([])
  const [notifications, setNotifications] = useState<NotificationItem[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [notifOpen, setNotifOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [ticket, setTicket] = useState('')
  const [refreshTick, setRefreshTick] = useState(0)
  const loadingRef = useRef(false)

  const timezone = overview?.timezone || 'Asia/Kolkata'

  useEffect(() => {
    const onResize = () => setIsNarrowScreen(window.innerWidth < 768)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const loadCoreState = useCallback(async () => {
    if (!token || loadingRef.current) return
    loadingRef.current = true
    try {
      const [ov, camRes, notifRes] = await Promise.all([
        apiFetch<OverviewResponse>('/overview', token),
        apiFetch<{ cameras: CameraConfigItem[] }>('/cameras', token),
        apiFetch<{ notifications: NotificationItem[]; unreadCount?: number }>('/notifications', token).catch(() => ({
          notifications: [],
          unreadCount: 0,
        })),
      ])
      setOverview(ov)
      setCameras(camRes.cameras || [])
      setNotifications(notifRes.notifications || [])
      setUnreadCount(notifRes.unreadCount ?? notifRes.notifications?.length ?? 0)
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (msg.includes('Authentication')) {
        setToken('')
        setUser(null)
        sessionStorage.removeItem('va_token')
        sessionStorage.removeItem('va_user')
      }
    } finally {
      loadingRef.current = false
    }
  }, [token])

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
    }, 8000)
    return () => {
      clearTimeout(initTimer)
      clearInterval(ticketTimer)
      clearInterval(pollTimer)
    }
  }, [token, loadCoreState])

  // Global desktop keyboard shortcuts
  useEffect(() => {
    if (!token) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const isTyping = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      if (e.key === 'Escape') {
        setNotifOpen(false)
        setProfileOpen(false)
        setShortcutsOpen(false)
        return
      }
      if (isTyping) return
      if (e.key === '?') {
        e.preventDefault()
        setShortcutsOpen((v) => !v)
      } else if (e.key === '/') {
        const searchEl = document.querySelector<HTMLInputElement>('input[type="search"], input[placeholder*="Search" i], input[placeholder*="Filter" i]')
        if (searchEl) {
          e.preventDefault()
          searchEl.focus()
        }
      } else if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        void loadCoreState()
        setRefreshTick((t) => t + 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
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
    setNotifOpen(false)
    setProfileOpen(false)
    sessionStorage.removeItem('va_token')
    sessionStorage.removeItem('va_user')
  }

  async function acknowledgeNotifications() {
    try {
      await apiFetch('/notifications/read-all', token, { method: 'POST' })
      await loadCoreState()
    } catch {
      // ignore
    }
  }

  const handleRefreshAll = useCallback(() => {
    void loadCoreState()
    setRefreshTick((t) => t + 1)
  }, [loadCoreState])

  const isAdmin = useMemo(() => (user ? ['admin', 'super_admin', 'campus_admin'].includes(user.role) : false), [user])
  const canOperate = useMemo(
    () => (user ? ['admin', 'super_admin', 'campus_admin', 'security_operator', 'faculty', 'attendance_reviewer'].includes(user.role) : false),
    [user]
  )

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

  const aiOnline = Boolean(overview?.ai?.online)
  const onlineCamCount = overview?.campusStats?.onlineCameras ?? cameras.filter((c) => c.live?.status === 'connected').length
  const openReviewCount = overview?.campusStats?.openReviewCases ?? 0

  return (
    <div className="ctrl-shell">
      <aside className={`ctrl-sidebar ${sidebarOpen ? 'open' : ''} ${sidebarCollapsed ? 'collapsed' : ''}`}>
        <div className="ctrl-sidebar-brand">
          <div className="brand-mark"><ShieldCheck size={17} /></div>
          <div className="ctrl-brand-text" style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: '#f8fafc', lineHeight: 1.1 }}>CampusVision</div>
            <div style={{ fontSize: 10, color: 'var(--dim)' }}>Enterprise VMS &amp; Attendance</div>
          </div>
          <button
            className="btn btn-sm"
            style={{ padding: '4px 5px' }}
            onClick={() => setSidebarCollapsed((c) => !c)}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {sidebarCollapsed ? <PanelLeftOpen size={13} /> : <PanelLeftClose size={13} />}
          </button>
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
                      title={it.label}
                      className={`ctrl-nav-btn ${page === it.id ? 'active' : ''}`}
                      onClick={() => {
                        setPage(it.id)
                        setSidebarOpen(false)
                      }}
                    >
                      <span className="ctrl-nav-left">
                        <Icon size={14} />
                        <span className="ctrl-nav-label">{it.label}</span>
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
          <div className="ctrl-status-box ctrl-footer-meta">
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ color: 'var(--muted)' }}>AI Service</span>
              <span className="mono" style={{ color: aiOnline ? '#34d399' : '#f87171', fontWeight: 600 }}>
                {aiOnline ? 'ONLINE' : 'OFFLINE'}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--muted)' }}>Cameras</span>
              <span className="mono" style={{ fontWeight: 600 }}>{onlineCamCount}/{cameras.length}</span>
            </div>
          </div>
          <button
            className="btn btn-sm"
            style={{ width: '100%' }}
            onClick={() => setPortalMode('mobile')}
            title="Switch to Phone-First Staff Portal"
          >
            <Smartphone size={13} />
            <span className="ctrl-nav-label">Mobile Staff Portal</span>
          </button>
        </div>
      </aside>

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
              <span className="badge badge-neutral">Session Idle</span>
            )}
            {overview?.testModeEnabled && <span className="badge badge-info">TEST MODE</span>}
          </div>

          <div className="topbar-right">
            <CampusClock timezone={timezone} />
            <span className={`badge ${wsConnected ? 'badge-ok' : 'badge-warn'}`}>
              {wsConnected ? 'Live Sync' : 'Reconnecting'}
            </span>
            <span className={`badge ${aiOnline ? 'badge-ok' : 'badge-err'}`}>
              AI: {aiOnline ? 'Online' : 'Offline'}
            </span>

            <button className="btn btn-sm" title="Refresh now (R)" onClick={handleRefreshAll}>
              <RefreshCw size={12} />
            </button>
            <button className="btn btn-sm" title="Keyboard Shortcuts (?)" onClick={() => setShortcutsOpen(true)}>
              <Keyboard size={12} />
            </button>

            {/* Notification Centre */}
            <div style={{ position: 'relative' }}>
              <button
                className="btn btn-sm"
                onClick={() => { setNotifOpen((v) => !v); setProfileOpen(false) }}
                title="Operational Notifications"
              >
                <Bell size={13} />
                {unreadCount > 0 && <span className="badge badge-warn" style={{ padding: '0 5px', fontSize: 10 }}>{unreadCount}</span>}
              </button>
              {notifOpen && (
                <div className="ctrl-popover">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <strong style={{ fontSize: 12 }}>Notification Centre ({notifications.length})</strong>
                    <button className="btn btn-sm" onClick={() => void acknowledgeNotifications()}>Clear Read</button>
                  </div>
                  {notifications.length === 0 ? (
                    <div style={{ padding: 18, textAlign: 'center', color: 'var(--dim)', fontSize: 11.5 }}>
                      No unresolved alerts or warnings.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {notifications.map((n) => (
                        <div
                          key={n.entity_uid || n.id}
                          className="stat-tile"
                          style={{ cursor: n.link_page ? 'pointer' : 'default' }}
                          onClick={() => {
                            if (n.link_page) {
                              setPage(n.link_page)
                              setNotifOpen(false)
                            }
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <strong style={{ fontSize: 11.5 }}>{n.title}</strong>
                            <span className={`badge ${n.severity === 'error' ? 'badge-err' : n.severity === 'warn' ? 'badge-warn' : 'badge-info'}`} style={{ fontSize: 9 }}>
                              {n.severity}
                            </span>
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>{n.message}</div>
                          <div className="mono" style={{ fontSize: 10, color: 'var(--dim)', marginTop: 2 }}>
                            {formatCampusTime(n.created_at, timezone)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Profile Menu */}
            <div style={{ position: 'relative' }}>
              <button
                className="btn btn-sm"
                onClick={() => { setProfileOpen((v) => !v); setNotifOpen(false) }}
              >
                <span style={{ fontWeight: 600 }}>{user.name}</span>
                <span className="badge badge-info" style={{ fontSize: 9.5 }}>{user.role}</span>
              </button>
              {profileOpen && (
                <div className="ctrl-popover" style={{ width: 230 }}>
                  <div style={{ fontSize: 12, fontWeight: 700 }}>{user.name}</div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 8 }}>{user.email} • {user.role}</div>
                  <button className="btn btn-sm" style={{ width: '100%', marginBottom: 6 }} onClick={() => setPortalMode('mobile')}>
                    <Smartphone size={12} /> Switch to Mobile Staff Portal
                  </button>
                  <button className="btn btn-sm btn-danger" style={{ width: '100%' }} onClick={logout}>
                    <LogOut size={12} /> Sign Out
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        <main className="main-scroll">
          {page === 'Overview' && (
            <OverviewPage
              token={token}
              isAdmin={isAdmin}
              overview={overview}
              ticket={ticket}
              timezone={timezone}
              onNavigate={setPage}
              onRefresh={handleRefreshAll}
            />
          )}
          {page === 'Live Cameras' && (
            <LiveWallPage
              token={token}
              user={user}
              ticket={ticket}
              timezone={timezone}
              cameras={cameras}
              onRefresh={handleRefreshAll}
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
              canManage={isAdmin}
              onRefresh={handleRefreshAll}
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
          {page === 'Students' && <StudentsPage token={token} isAdmin={isAdmin} />}
          {page === 'Unknown People' && (
            <UnknownsPage token={token} ticket={ticket} timezone={timezone} canReview={canOperate} refreshTick={refreshTick} />
          )}
          {page === 'Review Queue' && (
            <ReviewQueuePage
              token={token}
              user={user}
              ticket={ticket}
              timezone={timezone}
              onRefresh={handleRefreshAll}
            />
          )}
          {page === 'Staff Verification' && (
            <StaffVerificationPage token={token} user={user} ticket={ticket} timezone={timezone} />
          )}
          {page === 'Sessions' && (
            <SessionsPage
              token={token}
              timezone={timezone}
              canManage={canOperate}
              refreshTick={refreshTick}
              onSessionChange={handleRefreshAll}
            />
          )}
          {page === 'Events' && (
            <EventsPage
              token={token}
              user={user}
              ticket={ticket}
              timezone={timezone}
              overview={overview}
              refreshTick={refreshTick}
              onRefresh={handleRefreshAll}
            />
          )}
          {page === 'Recordings' && (
            <RecordingsPage token={token} user={user} ticket={ticket} timezone={timezone} cameras={cameras} />
          )}
          {page === 'Analytics' && <AnalyticsPage token={token} refreshTick={refreshTick} />}
          {page === 'User Management' && <UserManagementPage token={token} user={user} timezone={timezone} />}
          {page === 'System Health' && <SystemHealthPage token={token} timezone={timezone} />}
          {page === 'Settings' && (
            <SettingsPage
              token={token}
              isAdmin={isAdmin}
              cameras={cameras}
              onUpdated={handleRefreshAll}
            />
          )}
        </main>
      </div>

      {shortcutsOpen && (
        <ModalDialog title="Desktop Control Centre Shortcuts" onClose={() => setShortcutsOpen(false)} maxWidth={440}>
          <table>
            <thead>
              <tr><th>Key</th><th>Action</th></tr>
            </thead>
            <tbody>
              <tr><td className="mono">/</td><td>Focus search / filter input on active page</td></tr>
              <tr><td className="mono">R</td><td>Refresh live telemetry &amp; camera states</td></tr>
              <tr><td className="mono">1 / 2 / 3 / 4</td><td>Switch Live Camera grid (1x1, 1x2, 2x2, 3x3)</td></tr>
              <tr><td className="mono">F</td><td>Toggle fullscreen on primary stream (Live Cameras)</td></tr>
              <tr><td className="mono">Esc</td><td>Close active modal, popover, or fullscreen tile</td></tr>
              <tr><td className="mono">?</td><td>Toggle this keyboard shortcuts reference</td></tr>
            </tbody>
          </table>
        </ModalDialog>
      )}
    </div>
  )
}
