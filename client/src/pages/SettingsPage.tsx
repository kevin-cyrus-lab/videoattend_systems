import { useEffect, useState } from 'react'
import { FlaskConical, Lock, Save, Sliders } from 'lucide-react'
import { apiFetch } from '../api'
import type { CameraConfigItem, TestScenarioResponse } from '../types'

type Props = {
  token: string
  isAdmin: boolean
  cameras: CameraConfigItem[]
  onUpdated: () => void
}

export default function SettingsPage({ token, isAdmin, cameras, onUpdated }: Props) {
  const [settings, setSettings] = useState<Record<string, string>>({})
  const [entryUrl, setEntryUrl] = useState('')
  const [exitUrl, setExitUrl] = useState('')
  const [entryName, setEntryName] = useState('Entry Camera')
  const [exitName, setExitName] = useState('Exit Camera')
  const [testResult, setTestResult] = useState<TestScenarioResponse | null>(null)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    void apiFetch<{ settings: Record<string, string> }>('/settings', token)
      .then((d) => setSettings(d.settings || {}))
      .catch(() => {})
  }, [token])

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
    const url = role === 'entry' ? entryUrl : exitUrl
    const name = role === 'entry' ? entryName : exitName
    try {
      await apiFetch(`/cameras/${role}`, token, {
        method: 'PUT',
        body: JSON.stringify({ name, ...(url.trim() ? { rtsp_url: url.trim() } : {}) }),
      })
      if (role === 'entry') setEntryUrl('')
      else setExitUrl('')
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

  const entryCam = cameras.find((c) => c.role === 'entry')
  const exitCam = cameras.find((c) => c.role === 'exit')

  return (
    <div>
      {!isAdmin && (
        <div className="panel" style={{ borderColor: '#fcd34d', background: '#fffbeb', color: '#78350f' }}>
          <Lock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
          Read-only view. Only <strong>Administrator</strong> accounts can modify camera RTSP credentials, thresholds, or test mode.
        </div>
      )}
      {msg && <div className="panel" style={{ padding: '10px 14px', borderColor: '#818cf8', background: '#eef2ff' }}>{msg}</div>}

      <div className="grid-2">
        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title">Entry Camera Configuration (172.33.15.101)</h3>
            <span className="badge badge-ok">ENTRY</span>
          </div>
          <div className="mono" style={{ fontSize: 11, color: '#94a3b8', marginBottom: 8 }}>
            Current: {entryCam?.masked_url || 'rtsp://****@172.33.15.101:554/stream1'}
          </div>
          <label className="field-label">Camera Name</label>
          <input disabled={!isAdmin} value={entryName} onChange={(e) => setEntryName(e.target.value)} />
          <label className="field-label">New RTSP URL (leave blank to keep existing encrypted credentials)</label>
          <input
            disabled={!isAdmin}
            type="password"
            placeholder="rtsp://username:password@172.33.15.101:554/stream1"
            value={entryUrl}
            onChange={(e) => setEntryUrl(e.target.value)}
          />
          {isAdmin && (
            <button className="btn btn-primary" style={{ marginTop: 10 }} onClick={() => { void saveCamera('entry') }}>
              <Save size={13} /> Save Entry Camera
            </button>
          )}
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3 className="panel-title">Exit Camera Configuration (172.33.15.102)</h3>
            <span className="badge badge-warn">EXIT</span>
          </div>
          <div className="mono" style={{ fontSize: 11, color: '#94a3b8', marginBottom: 8 }}>
            Current: {exitCam?.masked_url || 'rtsp://****@172.33.15.102:554/stream1'}
          </div>
          <label className="field-label">Camera Name</label>
          <input disabled={!isAdmin} value={exitName} onChange={(e) => setExitName(e.target.value)} />
          <label className="field-label">New RTSP URL (leave blank to keep existing encrypted credentials)</label>
          <input
            disabled={!isAdmin}
            type="password"
            placeholder="rtsp://username:password@172.33.15.102:554/stream1"
            value={exitUrl}
            onChange={(e) => setExitUrl(e.target.value)}
          />
          {isAdmin && (
            <button className="btn btn-primary" style={{ marginTop: 10 }} onClick={() => { void saveCamera('exit') }}>
              <Save size={13} /> Save Exit Camera
            </button>
          )}
        </div>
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
            <h3 className="panel-title"><FlaskConical size={15} color="#22d3ee" /> Safe Isolated Test Mode</h3>
            <span className="badge badge-info">TEST MODE ACTIVE</span>
          </div>
          <p style={{ fontSize: 12, color: '#94a3b8' }}>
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
    </div>
  )
}
