import { useEffect, useState } from 'react'
import { FlaskConical, Lock, RotateCcw, Save, Sliders } from 'lucide-react'
import { apiFetch } from '../api'
import ResetOperationalModal from '../components/ResetOperationalModal'
import type { CameraConfigItem, TestScenarioResponse } from '../types'

type Props = {
  token: string
  isAdmin: boolean
  cameras: CameraConfigItem[]
  onUpdated: () => void
}

type CameraFormState = {
  name: string
  management_ip: string
  ip_address: string
  port: string
  stream_path: string
  username: string
  password: string
  subnet_mask: string
  gateway: string
  transport: string
  codec_preference: string
  connect_timeout_ms: string
  read_timeout_ms: string
  enabled: boolean
  rtsp_url: string
}

function buildFormFromCam(cam: CameraConfigItem | undefined, role: 'entry' | 'exit'): CameraFormState {
  return {
    name: cam?.name || (role === 'entry' ? 'Entry Camera' : 'Exit Camera'),
    management_ip: cam?.management_ip || (role === 'entry' ? '192.168.1.227' : '192.168.1.244'),
    ip_address: cam?.ip_address || (role === 'entry' ? '172.33.15.101' : '172.33.15.102'),
    port: String(cam?.port || 554),
    stream_path: cam?.stream_path || '/stream1',
    username: '',
    password: '',
    subnet_mask: cam?.subnet_mask || '255.255.255.0',
    gateway: cam?.gateway || (role === 'entry' ? '172.33.13.1' : '172.33.15.1'),
    transport: cam?.transport || 'tcp',
    codec_preference: cam?.codec_preference || 'auto',
    connect_timeout_ms: String(cam?.connect_timeout_ms || 8000),
    read_timeout_ms: String(cam?.read_timeout_ms || 5000),
    enabled: cam ? Boolean(cam.enabled) : true,
    rtsp_url: '',
  }
}

export default function SettingsPage({ token, isAdmin, cameras, onUpdated }: Props) {
  const [settings, setSettings] = useState<Record<string, string>>({})
  const entryCam = cameras.find((c) => c.role === 'entry')
  const exitCam = cameras.find((c) => c.role === 'exit')

  const [entryForm, setEntryForm] = useState<CameraFormState>(() => buildFormFromCam(entryCam, 'entry'))
  const [exitForm, setExitForm] = useState<CameraFormState>(() => buildFormFromCam(exitCam, 'exit'))
  const [syncedCamKeys, setSyncedCamKeys] = useState('')
  const [testResult, setTestResult] = useState<TestScenarioResponse | null>(null)
  const [msg, setMsg] = useState('')
  const [showResetModal, setShowResetModal] = useState(false)

  useEffect(() => {
    void apiFetch<{ settings: Record<string, string> }>('/settings', token)
      .then((d) => setSettings(d.settings || {}))
      .catch(() => {})
  }, [token])

  useEffect(() => {
    const sig = `${entryCam?.ip_address}:${entryCam?.gateway}:${exitCam?.ip_address}:${exitCam?.gateway}`
    if (sig !== syncedCamKeys && (entryCam || exitCam)) {
      const t = setTimeout(() => {
        if (entryCam) setEntryForm(buildFormFromCam(entryCam, 'entry'))
        if (exitCam) setExitForm(buildFormFromCam(exitCam, 'exit'))
        setSyncedCamKeys(sig)
      }, 0)
      return () => clearTimeout(t)
    }
  }, [entryCam, exitCam, syncedCamKeys])

  async function saveThresholds() {
    setMsg('')
    try {
      await apiFetch('/settings', token, { method: 'PUT', body: JSON.stringify(settings) })
      setMsg('System thresholds & privacy settings updated and synced to AI server.')
      onUpdated()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to save settings')
    }
  }

  async function saveCamera(role: 'entry' | 'exit') {
    setMsg('')
    const f = role === 'entry' ? entryForm : exitForm
    const setF = role === 'entry' ? setEntryForm : setExitForm
    try {
      const body: Record<string, unknown> = {
        name: f.name,
        management_ip: f.management_ip,
        ip_address: f.ip_address,
        port: Number(f.port),
        stream_path: f.stream_path,
        subnet_mask: f.subnet_mask,
        gateway: f.gateway,
        transport: f.transport,
        codec_preference: f.codec_preference,
        connect_timeout_ms: Number(f.connect_timeout_ms),
        read_timeout_ms: Number(f.read_timeout_ms),
        enabled: f.enabled,
      }
      if (f.username.trim()) body.username = f.username.trim()
      if (f.password) body.password = f.password
      if (f.rtsp_url.trim()) body.rtsp_url = f.rtsp_url.trim()

      await apiFetch(`/cameras/${role}`, token, {
        method: 'PUT',
        body: JSON.stringify(body),
      })
      setF({ ...f, password: '', rtsp_url: '' })
      setMsg(`${role.toUpperCase()} camera configuration encrypted & saved.`)
      onUpdated()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Failed to save camera')
    }
  }

  async function runTestScenario() {
    setMsg('')
    setTestResult(null)
    try {
      const r = await apiFetch<TestScenarioResponse>('/test-mode/run-scenario', token, { method: 'POST' })
      setTestResult(r)
      setMsg(`Isolated Test Mode scenario executed on test session #${r.testSessionId}.`)
      onUpdated()
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Test scenario failed')
    }
  }

  const renderCameraCard = (role: 'entry' | 'exit', cam: CameraConfigItem | undefined, form: CameraFormState, setForm: (v: CameraFormState) => void) => (
    <div className="panel" style={{ borderTop: `3px solid ${role === 'entry' ? '#059669' : '#d97706'}` }}>
      <div className="panel-header">
        <h3 className="panel-title">
          {role === 'entry' ? 'Entry Camera Configuration' : 'Exit Camera Configuration'}
        </h3>
        <span className={`badge ${role === 'entry' ? 'badge-ok' : 'badge-warn'}`}>{role.toUpperCase()}</span>
      </div>
      <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 8 }}>
        Active Stream: {cam?.masked_url || `rtsp://${form.ip_address}:${form.port}${form.stream_path}`}
      </div>

      <div className="grid-2" style={{ gap: 10 }}>
        <div>
          <label className="field-label">Camera Name</label>
          <input disabled={!isAdmin} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </div>
        <div>
          <label className="field-label">Management Web IP (Browser UI)</label>
          <input disabled={!isAdmin} value={form.management_ip} onChange={(e) => setForm({ ...form, management_ip: e.target.value })} />
        </div>
        <div>
          <label className="field-label">RTSP Stream IP</label>
          <input disabled={!isAdmin} value={form.ip_address} onChange={(e) => setForm({ ...form, ip_address: e.target.value })} />
        </div>
        <div>
          <label className="field-label">RTSP Port</label>
          <input disabled={!isAdmin} type="number" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} />
        </div>
        <div>
          <label className="field-label">RTSP Stream Path</label>
          <input disabled={!isAdmin} value={form.stream_path} onChange={(e) => setForm({ ...form, stream_path: e.target.value })} />
        </div>
        <div>
          <label className="field-label">Subnet Mask</label>
          <input disabled={!isAdmin} value={form.subnet_mask} onChange={(e) => setForm({ ...form, subnet_mask: e.target.value })} />
        </div>
        <div>
          <label className="field-label">Gateway</label>
          <input disabled={!isAdmin} value={form.gateway} onChange={(e) => setForm({ ...form, gateway: e.target.value })} />
        </div>
        <div>
          <label className="field-label">Stream Transport</label>
          <select disabled={!isAdmin} value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value })}>
            <option value="tcp">TCP (Recommended)</option>
            <option value="udp">UDP</option>
          </select>
        </div>
        <div>
          <label className="field-label">Codec Preference</label>
          <select disabled={!isAdmin} value={form.codec_preference} onChange={(e) => setForm({ ...form, codec_preference: e.target.value })}>
            <option value="auto">Auto (Detect SDP)</option>
            <option value="h264">H.264 (Recommended Baseline)</option>
            <option value="h265">H.265 / HEVC</option>
          </select>
        </div>
        <div>
          <label className="field-label">Camera Enabled</label>
          <select disabled={!isAdmin} value={form.enabled ? 'true' : 'false'} onChange={(e) => setForm({ ...form, enabled: e.target.value === 'true' })}>
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
          </select>
        </div>
        <div>
          <label className="field-label">Connect Timeout (ms)</label>
          <input disabled={!isAdmin} type="number" value={form.connect_timeout_ms} onChange={(e) => setForm({ ...form, connect_timeout_ms: e.target.value })} />
        </div>
        <div>
          <label className="field-label">Read Timeout (ms)</label>
          <input disabled={!isAdmin} type="number" value={form.read_timeout_ms} onChange={(e) => setForm({ ...form, read_timeout_ms: e.target.value })} />
        </div>
        <div>
          <label className="field-label">RTSP Username (blank = keep)</label>
          <input disabled={!isAdmin} placeholder="Optional username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
        </div>
        <div>
          <label className="field-label">RTSP Password (blank = keep)</label>
          <input disabled={!isAdmin} type="password" placeholder="Optional password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </div>
      </div>

      <label className="field-label">Or Paste Full RTSP URL Override (optional)</label>
      <input
        disabled={!isAdmin}
        type="password"
        placeholder={`rtsp://username:password@${form.ip_address}:${form.port}${form.stream_path}`}
        value={form.rtsp_url}
        onChange={(e) => setForm({ ...form, rtsp_url: e.target.value })}
      />

      {isAdmin && (
        <button className="btn btn-primary" style={{ marginTop: 10 }} onClick={() => { void saveCamera(role) }}>
          <Save size={13} /> Save {role === 'entry' ? 'Entry' : 'Exit'} Camera
        </button>
      )}
    </div>
  )

  return (
    <div>
      {!isAdmin && (
        <div className="panel" style={{ borderColor: 'rgba(245,158,11,0.42)', background: 'var(--amber-bg)', color: '#fde68a' }}>
          <Lock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
          Read-only view. Only <strong>Administrator</strong> accounts can modify camera RTSP credentials, thresholds, or test mode.
        </div>
      )}
      {msg && <div className="panel" style={{ padding: '10px 14px', borderColor: 'rgba(59,130,246,0.45)', background: 'var(--accent-bg)', color: '#bfdbfe' }}>{msg}</div>}

      <div className="grid-2">
        {renderCameraCard('entry', entryCam, entryForm, setEntryForm)}
        {renderCameraCard('exit', exitCam, exitForm, setExitForm)}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title"><Sliders size={15} /> AI Recognition, Quality &amp; Privacy Policy</h3>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
          {[
            ['recognition_threshold', 'Cosine Recognition Threshold (0.35–0.75)'],
            ['recognition_margin', 'Top-1 vs Top-2 Margin'],
            ['min_face_score', 'YuNet Min Detection Score'],
            ['min_face_size_px', 'Min Face Size (px)'],
            ['blur_threshold', 'Laplacian Blur Threshold'],
            ['low_light_luma_threshold', 'Low-Light Luma Threshold'],
            ['inference_interval_ms', 'Inference Interval (ms)'],
            ['event_cooldown_seconds', 'Event Cooldown (seconds)'],
            ['track_expiry_seconds', 'Track Expiry (seconds)'],
            ['confirmation_frames', 'Confirmation Frames'],
            ['unknown_retention_days', 'Unknown Retention (days)'],
            ['campus_timezone', 'Campus Timezone'],
          ].map(([key, label]) => (
            <div key={key}>
              <label className="field-label">{label}</label>
              <input
                disabled={!isAdmin}
                value={settings[key] ?? ''}
                onChange={(e) => setSettings({ ...settings, [key]: e.target.value })}
              />
            </div>
          ))}

          <div>
            <label className="field-label">Adaptive Low-Light Enhancement</label>
            <select disabled={!isAdmin} value={settings.enhance_low_light || 'true'} onChange={(e) => setSettings({ ...settings, enhance_low_light: e.target.value })}>
              <option value="true">Enabled (only below luma threshold)</option>
              <option value="false">Disabled</option>
            </select>
          </div>
          <div>
            <label className="field-label">Store Unknown Face Thumbnails</label>
            <select disabled={!isAdmin} value={settings.store_unknown_thumbnails || 'false'} onChange={(e) => setSettings({ ...settings, store_unknown_thumbnails: e.target.value })}>
              <option value="false">Disabled (Privacy Strict)</option>
              <option value="true">Enabled (Auto-purged by retention)</option>
            </select>
          </div>
          <div>
            <label className="field-label">Streaming Connection Profile</label>
            <select disabled={!isAdmin} value={settings.connection_profile || 'low_latency'} onChange={(e) => setSettings({ ...settings, connection_profile: e.target.value })}>
              <option value="low_latency">Low Latency (nobuffer, 1-frame buffer, 15 FPS relay)</option>
              <option value="normal">Normal Balanced (2-frame buffer, 12 FPS relay)</option>
              <option value="high_stability">High Stability (3-frame buffer, tolerant jitter)</option>
              <option value="resource_saving">Resource Saving (480px preview, reduced AI rate)</option>
            </select>
          </div>
          <div>
            <label className="field-label">Safe Test Mode</label>
            <select disabled={!isAdmin} value={settings.test_mode_enabled || 'false'} onChange={(e) => setSettings({ ...settings, test_mode_enabled: e.target.value })}>
              <option value="false">Disabled (Production Only)</option>
              <option value="true">Enabled (Isolated Test Sessions)</option>
            </select>
          </div>
        </div>

        {isAdmin && (
          <button className="btn btn-primary" style={{ marginTop: 14 }} onClick={() => { void saveThresholds() }}>
            <Save size={13} /> Save &amp; Sync Settings
          </button>
        )}
      </div>

      {isAdmin && settings.test_mode_enabled === 'true' && (
        <div className="panel" style={{ borderColor: 'rgba(6, 182, 212, 0.4)' }}>
          <div className="panel-header">
            <h3 className="panel-title"><FlaskConical size={15} color="#0891b2" /> Safe Isolated Test Mode</h3>
            <span className="badge badge-info">TEST MODE ACTIVE</span>
          </div>
          <p style={{ fontSize: 12, color: 'var(--muted)' }}>
            Test Mode creates isolated <span className="mono">is_test_session=1</span> sessions and never contaminates real classroom attendance records.
          </p>
          <button className="btn btn-primary" onClick={() => { void runTestScenario() }}>
            Run End-to-End AI Detection &amp; Deduplication Test
          </button>
          {testResult && (
            <pre className="mono" style={{ marginTop: 10, padding: 10, background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 11, overflowX: 'auto' }}>
              {JSON.stringify(testResult, null, 2)}
            </pre>
          )}
        </div>
      )}

      {isAdmin && (
        <div className="panel" style={{ borderColor: 'rgba(239,68,68,0.35)' }}>
          <div className="panel-header">
            <h3 className="panel-title"><RotateCcw size={15} color="#f87171" /> Reset Operational Attendance &amp; Session Data</h3>
            <button className="btn btn-danger btn-sm" onClick={() => setShowResetModal(true)}>
              <RotateCcw size={13} /> Reset Attendance Data
            </button>
          </div>
          <p style={{ fontSize: 12, color: 'var(--muted)', margin: 0 }}>
            Clears attendance logs, active/past sessions, unknown detections, review cases, staff verification clips, and saved recordings for a fresh demo or day — while preserving your entire registered student dataset, photos, and face embeddings.
          </p>
        </div>
      )}

      {showResetModal && (
        <ResetOperationalModal
          token={token}
          onClose={() => setShowResetModal(false)}
          onResetComplete={(summaryText) => {
            setMsg(summaryText)
            onUpdated()
          }}
        />
      )}
    </div>
  )
}
