import { useCallback, useEffect, useState } from 'react'
import { Lock, Plus, Shield, Trash2, Users } from 'lucide-react'
import { apiFetch, formatCampusDateTime } from '../api'
import type { ManagedUserItem, RetentionPolicyItem, User } from '../types'

type Props = {
  token: string
  user: User
  timezone: string
}

export default function UserManagementPage({ token, user, timezone }: Props) {
  const [users, setUsers] = useState<ManagedUserItem[]>([])
  const [policies, setPolicies] = useState<RetentionPolicyItem[]>([])
  const [form, setForm] = useState({ email: '', password: '', name: '', role: 'faculty', department: 'CSE' })
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const isAdmin = ['admin', 'super_admin'].includes(user.role)

  const load = useCallback(async () => {
    try {
      const [uRes, pRes] = await Promise.all([
        isAdmin ? apiFetch<{ users: ManagedUserItem[] }>('/users', token) : Promise.resolve({ users: [] }),
        apiFetch<{ policies: RetentionPolicyItem[] }>('/retention-policies', token),
      ])
      setUsers(uRes.users || [])
      setPolicies(pRes.policies || [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load user & policy data')
    }
  }, [token, isAdmin])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  async function createUser() {
    setErr('')
    setMsg('')
    try {
      await apiFetch('/users', token, { method: 'POST', body: JSON.stringify(form) })
      setForm({ email: '', password: '', name: '', role: 'faculty', department: 'CSE' })
      setMsg('Created user account')
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to create user')
    }
  }

  async function updateUserRole(u: ManagedUserItem, role: string) {
    await apiFetch(`/users/${u.id}`, token, { method: 'PATCH', body: JSON.stringify({ role }) })
    setMsg(`Updated role for ${u.email}`)
    await load()
  }

  async function removeUser(id: number) {
    await apiFetch(`/users/${id}`, token, { method: 'DELETE' })
    await load()
  }

  async function savePolicy(p: RetentionPolicyItem, days: number) {
    await apiFetch(`/retention-policies/${p.policy_key}`, token, {
      method: 'PUT',
      body: JSON.stringify({ retention_days: days, auto_delete: true }),
    })
    setMsg(`Updated ${p.label} retention to ${days} days`)
    await load()
  }

  async function runPurge() {
    const r = await apiFetch<{ removed: number }>('/retention-policies/purge', token, { method: 'POST' })
    setMsg(`Retention purge completed (${r.removed} expired items cleared)`)
  }

  return (
    <div>
      <div className="page-head">
        <div>
          <h2 className="page-title">User Access Management (RBAC) &amp; Data Retention</h2>
          <p className="page-sub">
            Backend-enforced role permissions (Super Admin, Campus Admin, Security Operator, Faculty, Attendance Reviewer, Auditor).
          </p>
        </div>
      </div>

      {err && <div className="card" style={{ borderColor: 'rgba(239,68,68,0.4)', background: 'var(--rose-bg)', marginBottom: 12 }}>{err}</div>}
      {msg && <div className="card" style={{ borderColor: 'rgba(16,185,129,0.4)', background: 'var(--emerald-bg)', marginBottom: 12 }}>{msg}</div>}

      {isAdmin && (
        <div className="grid-2" style={{ marginBottom: 16, alignItems: 'start' }}>
          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><Users size={15} color="#3b82f6" /> Registered Platform Accounts</h3>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Name / Email</th>
                    <th>Role</th>
                    <th>Dept</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{u.name}</div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>{u.email}</div>
                      </td>
                      <td>
                        <select
                          value={u.role}
                          onChange={(e) => void updateUserRole(u, e.target.value)}
                          style={{ width: 155, padding: '4px 7px' }}
                        >
                          <option value="admin">Super Admin</option>
                          <option value="campus_admin">Campus Admin</option>
                          <option value="security_operator">Security Operator</option>
                          <option value="faculty">Faculty / Staff</option>
                          <option value="attendance_reviewer">Attendance Reviewer</option>
                          <option value="reviewer">Read-Only Viewer</option>
                          <option value="auditor">Auditor</option>
                        </select>
                      </td>
                      <td>{u.department || '—'}</td>
                      <td>
                        {u.id !== user.id && (
                          <button className="btn btn-sm btn-danger" onClick={() => void removeUser(u.id)}>
                            <Trash2 size={11} />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title"><Plus size={15} color="#10b981" /> Provision New User Account</h3>
            </div>
            <label className="field-label">Full Name</label>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Prof. Priya S" />
            <label className="field-label">Email Address</label>
            <input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="priya@campus.edu" />
            <div className="grid-2">
              <div>
                <label className="field-label">Temporary Password (min 6 chars)</label>
                <input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              </div>
              <div>
                <label className="field-label">Assigned Role</label>
                <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                  <option value="faculty">Faculty / Staff</option>
                  <option value="campus_admin">Campus Admin</option>
                  <option value="security_operator">Security Operator</option>
                  <option value="attendance_reviewer">Attendance Reviewer</option>
                  <option value="auditor">Compliance Auditor</option>
                  <option value="super_admin">Super Admin</option>
                </select>
              </div>
            </div>
            <label className="field-label">Department</label>
            <input value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} />
            <button className="btn btn-primary" style={{ marginTop: 12, width: '100%' }} onClick={() => void createUser()}>
              <Shield size={13} /> Create RBAC User
            </button>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <h3 className="card-title"><Lock size={15} color="#f59e0b" /> Privacy &amp; Biometric Retention Policies</h3>
          {isAdmin && (
            <button className="btn btn-sm" onClick={() => void runPurge()}>Run Retention Purge Now</button>
          )}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Policy Category</th>
                <th>Description</th>
                <th>Retention (Days)</th>
                <th>Last Updated</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => (
                <tr key={p.policy_key}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{p.label}</div>
                    <span className="badge badge-neutral">{p.category}</span>
                  </td>
                  <td style={{ color: 'var(--muted)' }}>{p.description}</td>
                  <td>
                    {isAdmin ? (
                      <select
                        value={p.retention_days}
                        onChange={(e) => void savePolicy(p, Number(e.target.value))}
                        style={{ width: 110, padding: '4px 7px' }}
                      >
                        <option value={1}>1 day</option>
                        <option value={7}>7 days</option>
                        <option value={14}>14 days</option>
                        <option value={30}>30 days</option>
                        <option value={90}>90 days</option>
                        <option value={365}>365 days</option>
                      </select>
                    ) : (
                      <span className="mono">{p.retention_days}d</span>
                    )}
                  </td>
                  <td className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>{formatCampusDateTime(p.updated_at, timezone)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
