import { useEffect, useState } from 'react'

type Diagnostic = { id: number; at: number; level: 'info' | 'error'; message: string }

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

export function ConnectionLog({ path, onClosed }: { path: string; onClosed: () => void }) {
  const [entries, setEntries] = useState<Diagnostic[]>([])
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    const stream = new EventSource(`/api${path}/diagnostics`)
    stream.onopen = () => setConnected(true)
    stream.onerror = () => setConnected(false)
    stream.addEventListener('diagnostics', (event: MessageEvent<string>) => {
      const batch = (JSON.parse(event.data) as { entries: Diagnostic[] }).entries
      setEntries((previous) => [...batch.slice().reverse(), ...previous].slice(0, 80))
    })
    stream.addEventListener('diagnostics_closed', () => {
      stream.close()
      onClosed()
    })
    return () => stream.close()
  }, [path, onClosed])

  return <section className="panel connection-log" aria-label="实时连接日志">
    <div className="connection-log-header"><strong>连接与登录日志</strong>{!connected ? <small>正在连接日志流</small> : null}</div>
    <ol role="log" aria-label="连接日志记录" tabIndex={0}>
      {entries.map((entry) => <li key={entry.id} className={entry.level === 'error' ? 'connection-log-error' : ''}>
        <time dateTime={new Date(entry.at * 1000).toISOString()}>{clock.format(entry.at * 1000)}</time>
        <span>{entry.message}</span>
      </li>)}
    </ol>
  </section>
}
