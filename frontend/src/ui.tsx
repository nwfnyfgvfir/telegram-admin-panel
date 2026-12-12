/// <reference types="vite/client" />
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, CircleAlert, Inbox, X } from 'lucide-react'
import { api, type Egress, type Status } from './api'

export function TriCheckbox({ checked, indeterminate, ...props }: {
  checked: boolean; indeterminate: boolean; 'aria-label': string
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void
  onClick?: (event: React.MouseEvent<HTMLInputElement>) => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate
  }, [indeterminate])
  return <input ref={ref} className="selection-checkbox" type="checkbox" title={props['aria-label']} checked={checked} {...props} />
}

const STATUS: Record<Status, string> = {
  online: '在线', offline: '离线', queued: '排队中',
  connecting: '连接中', authorization: '待登录', blocked: '出口阻断', worker_error: '会话服务异常',
}

export function StatusPill({ status }: { status: Status }) {
  return <span className={`pill status-${status}`}><i />{STATUS[status]}</span>
}

export function Avatar({ name, seed = 0, small = false, circle = false }: { name: string; seed?: number; small?: boolean; circle?: boolean }) {
  const glyph = /[\u3400-\u9fff]/u.test(name) ? name.slice(0, 2) : name.split(/\s+/).map((n) => n[0]).join('').slice(0, 2)
  const color = (Array.from(name).reduce((total, char) => total + char.charCodeAt(0), seed) % 6 + 6) % 6
  return <span className={`avatar tone-${color}${small ? ' avatar-small' : ''}${circle ? ' avatar-circle' : ''}`} aria-hidden="true">{glyph || 'T'}</span>
}

export function ChatAvatar({ path, name, fileId, size = 'md' }: {
  path: string; name: string; fileId?: number | null; size?: 'sm' | 'md' | 'lg'
}) {
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [fileId, path])
  if (fileId && !failed) {
    return <img className={`chat-avatar chat-avatar-${size}`} src={`/api${path}/files/${fileId}?inline=true`}
      alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
  }
  const glyph = /[\u3400-\u9fff]/u.test(name) ? name.slice(0, 2) : name.split(/\s+/).map((n) => n[0]).join('').slice(0, 2)
  const color = (Array.from(name).reduce((total, char) => total + char.charCodeAt(0), 0) % 6 + 6) % 6
  return <span className={`avatar avatar-circle chat-avatar-${size} tone-${color}`} aria-hidden="true">{glyph || 'T'}</span>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><span className="empty-mark"><Inbox size={24} /></span><h3>{title}</h3>{children}</div>
}

export function openContextMenu(menu: HTMLDivElement | null, x: number, y: number) {
  if (!menu) return
  menu.showPopover()
  menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - menu.offsetWidth - 6))}px`
  menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - menu.offsetHeight - 6))}px`
  menu.querySelector('button')?.focus()
}

export function Dialog({ title, className, onClose, children }: {
  title: string; className: string; onClose: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])
  return <dialog ref={ref} className={`modal ${className}`} aria-label={title}
    onCancel={(event) => { event.preventDefault(); onClose() }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    {children}
  </dialog>
}

export function Modal({ title, description, onClose, children, wide = false, fullscreen = false }: {
  title: string; description?: string; onClose: () => void; children: ReactNode; wide?: boolean; fullscreen?: boolean
}) {
  return <Dialog title={title} className={`${wide ? 'modal-wide' : ''}${fullscreen ? ' modal-fullscreen' : ''}`} onClose={onClose}>
    <div className="modal-inner">
      <div className="modal-heading"><div><h2>{title}</h2>{description ? <p>{description}</p> : null}</div>
        <button className="icon-button" aria-label="关闭" onClick={onClose}><X size={19} /></button>
      </div>
      {children}
    </div>
  </Dialog>
}

export function Err({ message }: { message: string }) {
  return message ? <div className="error-line" role="alert"><CircleAlert size={16} />{message}</div> : null
}

export function browserLink(value: string) {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}

const flagUrls = import.meta.glob<string>('/node_modules/flag-icons/flags/4x3/[a-z][a-z].svg', {
  eager: true, query: '?no-inline', import: 'default',
})

type ExitRegion = { location: string | null; country_code: string | null }
const exitLocations = new Map<string, { expires: number; lookup: Promise<ExitRegion | null> }>()

function LocatedIp({ ip }: { ip: string }) {
  const [region, setRegion] = useState<ExitRegion | null>(null)
  useEffect(() => {
    let current = true
    let entry = exitLocations.get(ip)
    if (!entry || entry.expires < Date.now()) {
      const lookup = api<ExitRegion>(`/egress-location?ip=${encodeURIComponent(ip)}`).catch(() => null)
      entry = { expires: Date.now() + 600_000, lookup }
      exitLocations.set(ip, entry)
      if (exitLocations.size > 256) exitLocations.delete(exitLocations.keys().next().value!)
    }
    void entry.lookup.then((value) => { if (current) setRegion(value) })
    return () => { current = false }
  }, [ip])
  const code = region?.country_code
  const flag = code && flagUrls[`/node_modules/flag-icons/flags/4x3/${code.toLowerCase()}.svg`]
  return <>
    {flag
      ? <img className="exit-flag" src={flag} alt={region?.location ? '' : code} title={region?.location || code} width={20} height={15} />
      : <ArrowUpRight size={13} />}
    <span className="exit-details"><code>{ip}</code>
      {region?.location ? <small className="exit-location" title={region.location}>{region.location}</small> : null}
    </span>
  </>
}

export function ExitValue({ route }: { route: Pick<Egress, 'ip' | 'status'> | null }) {
  return route?.ip ? <span className={`exit-value ${route.status === 'blocked' ? 'exit-stale' : ''}`}>
    <LocatedIp key={route.ip} ip={route.ip} />
  </span> : <span className="muted">—</span>
}

export function dateLabel(timestamp?: number) {
  if (!timestamp) return '—'
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(timestamp * 1000)
}

const chatTimeOnly = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function chatTimeLabel(timestamp?: number) {
  if (!timestamp) return ''
  const date = new Date(timestamp * 1000)
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const targetStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const diffDays = Math.round((todayStart - targetStart) / 86400000)
  if (diffDays === 0) return chatTimeOnly.format(date)
  if (diffDays === 1) return '昨天'
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}/${date.getDate()}`
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function messageDayKey(timestamp: number) {
  const date = new Date(timestamp * 1000)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

export function messageDayLabel(timestamp: number) {
  const date = new Date(timestamp * 1000)
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const targetStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const diffDays = Math.round((todayStart - targetStart) / 86400000)
  if (diffDays === 0) return '今天'
  if (diffDays === 1) return '昨天'
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

export function messageClockLabel(timestamp?: number) {
  if (!timestamp) return ''
  return chatTimeOnly.format(new Date(timestamp * 1000))
}
