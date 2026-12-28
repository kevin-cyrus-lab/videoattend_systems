import { useEffect, useRef, useState } from 'react'

function resolveApiBase(): string {
  const envUrl = import.meta.env.VITE_API_URL as string | undefined
  if (envUrl && envUrl.trim()) return envUrl.replace(/\/+$/, '')
  if (typeof window === 'undefined') return 'http://localhost:3000/api'
  if (window.location.port === '5173') {
    return `${window.location.protocol}//${window.location.hostname || 'localhost'}:3000/api`
  }
  // Same-origin production deployment (Google Cloud Run / Render Web Service)
  return `${window.location.origin}/api`
}

function resolveWsBase(apiBase: string): string {
  const envWs = import.meta.env.VITE_WS_URL as string | undefined
  if (envWs && envWs.trim()) return envWs.replace(/\/+$/, '')
  return apiBase.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:').replace(/\/api$/, '') + '/ws'
}

export const API_BASE = resolveApiBase()
export const WS_BASE = resolveWsBase(API_BASE)
export const PHOTO_BASE = API_BASE.replace(/\/api$/, '') + '/photos'

export function mediaStreamUrl(camUid: string, ticket: string, width = 720): string {
  return `${API_BASE}/cameras/${encodeURIComponent(camUid)}/stream?ticket=${encodeURIComponent(ticket)}&width=${width}`
}

export function mediaSnapshotUrl(camUid: string, ticket: string, width = 720): string {
  return `${API_BASE}/cameras/${encodeURIComponent(camUid)}/snapshot?ticket=${encodeURIComponent(ticket)}&width=${width}`
}

export function recordingVideoUrl(id: number | string, ticket: string): string {
  return `${API_BASE}/recordings/${encodeURIComponent(String(id))}/media?ticket=${encodeURIComponent(ticket)}`
}

export function staffEvidenceVideoUrl(id: number | string, ticket: string): string {
  return `${API_BASE}/staff/verifications/${encodeURIComponent(String(id))}/video?ticket=${encodeURIComponent(ticket)}`
}

export function hasPerm(user: { role?: string; permissions?: string[] } | null, perm: string): boolean {
  if (!user) return false
  if (user.role === 'admin' || user.role === 'super_admin') return true
  if (Array.isArray(user.permissions)) return user.permissions.includes(perm)
  return false
}

export type { User } from './types'

export async function apiFetch<T = Record<string, unknown>>(
  path: string,
  token: string,
  options: RequestInit = {}
): Promise<T> {
  const isForm = options.body instanceof FormData
  const headers: Record<string, string> = {
    ...(isForm ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers as Record<string, string> | undefined),
  }
  if (token) headers.Authorization = `Bearer ${token}`

  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, { ...options, headers })
  } catch {
    throw new Error(`Cannot reach backend API at ${API_BASE}. Make sure the Node backend server is running.`)
  }
  const text = await res.text()
  let data: Record<string, unknown>
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    data = { error: text }
  }
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `Request failed (${res.status})`)
  }
  return data as T
}

export async function getStreamTicket(token: string): Promise<string> {
  const res = await apiFetch<{ ticket: string }>('/auth/stream-ticket', token, { method: 'POST' })
  return res.ticket
}

export function formatCampusTime(iso: string | null | undefined, tz = 'Asia/Kolkata'): string {
  if (!iso) return '—'
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date(iso))
  } catch {
    return new Date(iso).toLocaleTimeString()
  }
}

export function formatCampusDateTime(iso: string | null | undefined, tz = 'Asia/Kolkata'): string {
  if (!iso) return '—'
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date(iso))
  } catch {
    return new Date(iso).toLocaleString()
  }
}

export function useRealtimeSocket(
  token: string,
  onEvent: (msg: { type: string; payload?: unknown }) => void
) {
  const [connected, setConnected] = useState(false)
  const cbRef = useRef(onEvent)

  useEffect(() => {
    cbRef.current = onEvent
  }, [onEvent])

  useEffect(() => {
    if (!token) return
    let active = true
    let ws: WebSocket | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    function connect() {
      if (!active) return
      ws = new WebSocket(`${WS_BASE}?token=${encodeURIComponent(token)}`)
      ws.onopen = () => {
        if (active) setConnected(true)
      }
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as { type: string; payload?: unknown }
          cbRef.current(parsed)
        } catch {
          // ignore malformed frame
        }
      }
      ws.onclose = () => {
        if (!active) return
        setConnected(false)
        timer = setTimeout(connect, 2500)
      }
      ws.onerror = () => {
        ws?.close()
      }
    }

    connect()
    return () => {
      active = false
      if (timer) clearTimeout(timer)
      ws?.close()
    }
  }, [token])

  return connected
}
