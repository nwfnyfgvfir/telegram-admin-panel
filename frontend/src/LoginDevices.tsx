import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { api, errorText } from './api'
import type { Choice } from './EntityPicker'
import { Empty, Err } from './ui'

type LoginSession = {
  id: string | number
  is_current?: boolean
  is_unconfirmed?: boolean
  is_password_pending?: boolean
  can_accept_calls?: boolean
  can_accept_secret_chats?: boolean
  device_model?: string
  application_name?: string
  application_version?: string
  platform?: string
  system_version?: string
  ip_address?: string
  location?: string
  log_in_date?: number
  last_active_date?: number
}

const sessionDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23',
})
const sessionZone = new Intl.DateTimeFormat('zh-CN', { timeZoneName: 'shortOffset' })

function SessionTime({ timestamp }: { timestamp?: number }) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return <span className="muted">未提供</span>
  const date = new Date(timestamp * 1000)
  if (Number.isNaN(date.getTime())) return <span className="muted">未提供</span>
  const offset = sessionZone.formatToParts(date).find((part) => part.type === 'timeZoneName')?.value
  return <time dateTime={date.toISOString()}>{sessionDate.format(date)}{offset ? ` (${offset})` : ''}</time>
}

function DeviceDetails({ session, onTerminate, onConfirm }: {
  session: LoginSession; onTerminate?: (choice: Choice) => void; onConfirm?: (choice: Choice) => void
}) {
  const label = session.device_model?.trim() || session.application_name?.trim() || '未知设备'
  const application = [session.application_name, session.application_version].filter(Boolean).join(' ')
  const detail = [session.application_name, session.location].filter(Boolean).join(' · ')
  return <li className="login-device">
    <div className="login-device-heading">
      <h4>{label}</h4>
      {session.is_current ? <span className="login-device-current">当前面板会话</span> : null}
      {session.is_unconfirmed ? <span className="login-device-pending">待确认</span> : null}
      {session.is_password_pending ? <span className="login-device-pending">等待两步验证</span> : null}
    </div>
    <dl className="login-device-facts">
      <div><dt>最后活跃</dt><dd><SessionTime timestamp={session.last_active_date} /></dd></div>
      <div><dt>登录时间</dt><dd><SessionTime timestamp={session.log_in_date} /></dd></div>
      {application ? <div><dt>应用与版本</dt><dd>{application}</dd></div> : null}
      {session.platform ? <div><dt>平台</dt><dd>{session.platform}</dd></div> : null}
      {session.system_version ? <div><dt>系统版本</dt><dd>{session.system_version}</dd></div> : null}
      {session.ip_address ? <div><dt>会话 IP</dt><dd><code>{session.ip_address}</code></dd></div> : null}
      {session.location ? <div><dt>地区</dt><dd>{session.location}</dd></div> : null}
      {typeof session.can_accept_calls === 'boolean' ? <div><dt>接收通话</dt><dd>{session.can_accept_calls ? '允许' : '关闭'}</dd></div> : null}
      {typeof session.can_accept_secret_chats === 'boolean'
        ? <div><dt>接收秘密聊天</dt><dd>{session.can_accept_secret_chats ? '允许' : '关闭'}</dd></div> : null}
    </dl>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
      {session.is_unconfirmed && onConfirm ? <button type="button" className="button primary compact"
        onClick={() => onConfirm({ value: String(session.id), label, detail })}>确认此登录设备</button> : null}
      {session.is_current === false && onTerminate ? <button type="button" className="button text-danger compact"
        onClick={() => onTerminate({ value: String(session.id), label, detail })}>结束指定设备会话</button> : null}
    </div>
  </li>
}

export function LoginDevices({ path, onTerminate, onConfirm }: {
  path: string; onTerminate?: (choice: Choice) => void; onConfirm?: (choice: Choice) => void
}) {
  const [sessions, setSessions] = useState<LoginSession[]>([])
  const [requestedAt, setRequestedAt] = useState<number>()
  const [retry, setRetry] = useState(0)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void api<{ sessions: LoginSession[] }>(`${path}/actions/sessions`, {
      method: 'POST', body: '{}', signal: controller.signal,
    }).then((data) => {
      if (controller.signal.aborted) return
      setSessions(data.sessions ?? [])
      setRequestedAt(Date.now() / 1000)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(errorText(failure))
    }).finally(() => {
      if (!controller.signal.aborted) setPending(false)
    })
    return () => controller.abort()
  }, [path, retry])

  return <section className="login-devices" aria-label="登录设备详情">
    <div className="login-devices-toolbar">
      <h3>查看登录设备</h3>
      <button type="button" className="button secondary compact" disabled={pending} onClick={() => {
        setPending(true)
        setError('')
        setRetry((previous) => previous + 1)
      }}><RefreshCw size={15} />刷新设备</button>
    </div>
    {requestedAt ? <small className="muted">查询时间 <SessionTime timestamp={requestedAt} /></small> : null}
    {pending ? <p className="muted" role="status">正在读取登录设备…</p> : null}
    <Err message={error} />
    {sessions.length ? <ul className="login-device-list">
      {sessions.map((session) => <DeviceDetails key={session.id} session={session} onTerminate={onTerminate} onConfirm={onConfirm} />)}
    </ul> : !pending && !error ? <Empty title="暂无登录设备" /> : null}
  </section>
}
