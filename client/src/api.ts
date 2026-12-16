import { useEffect, useRef, useState } from 'react'

export const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000/api'
export const WS_BASE = import.meta.env.VITE_WS_URL || 'ws://localhost:3000/ws'
export const PHOTO_BASE = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api').replace(/\/api$/, '') + '/photos'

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

  const res = await fetch(`${API_BASE}${path}`, { ...options, headers })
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
