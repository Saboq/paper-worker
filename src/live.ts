import { useEffect, useRef, useState } from 'react'

/**
 * Ersatz für Dexie's useLiveQuery: führt die Abfrage aus und wiederholt sie, sobald der Server
 * eine Änderung meldet (Server-Sent Events). So erscheinen auch Änderungen aus anderen Tabs
 * oder von der KI über MCP sofort.
 */
type Listener = () => void
const listeners = new Set<Listener>()
let source: EventSource | null = null
let online = true
const statusListeners = new Set<(on: boolean) => void>()

function connect() {
  if (source || typeof EventSource === 'undefined') return
  source = new EventSource('/api/events')
  let timer = 0
  source.onmessage = (m) => {
    clearTimeout(timer)
    timer = window.setTimeout(() => listeners.forEach((l) => l()), 60) // Änderungen bündeln
  }
  source.onopen = () => {
    if (!online) listeners.forEach((l) => l()) // nach Verbindungsabbruch alles neu laden
    online = true
    statusListeners.forEach((s) => s(true))
  }
  source.onerror = () => {
    online = false
    statusListeners.forEach((s) => s(false))
  }
}

export function useLiveQuery<T>(fn: () => Promise<T> | T, deps: unknown[] = []): T | undefined {
  const [value, setValue] = useState<T>()
  const fnRef = useRef(fn)
  fnRef.current = fn
  useEffect(() => {
    connect()
    let alive = true
    let seq = 0
    const run = async () => {
      const my = ++seq
      try {
        const v = await fnRef.current()
        if (alive && my === seq) setValue(() => v)
      } catch (e) {
        console.warn('Abfrage fehlgeschlagen', e)
      }
    }
    run()
    listeners.add(run)
    return () => {
      alive = false
      listeners.delete(run)
    }
  }, deps) // eslint-disable-line react-hooks/exhaustive-deps
  return value
}

/** Verbindungsstatus zum Server (für die Statusanzeige). */
export function useServerOnline() {
  const [on, setOn] = useState(online)
  useEffect(() => {
    connect()
    statusListeners.add(setOn)
    return () => {
      statusListeners.delete(setOn)
    }
  }, [])
  return on
}
