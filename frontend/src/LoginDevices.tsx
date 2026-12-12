import { useEffect, useState } from 'react'
import { ChevronDown, Laptop, RefreshCw, Smartphone, Tablet } from 'lucide-react'
import { api, errorText, post, type Notify } from './api'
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

type DeviceAction = 'confirm_session' | 'terminate' | 'terminate_others'

function DeviceDetails({ session, busy, onAction }: {
  session: LoginSession; busy: boolean; onAction: (action: DeviceAction, session: LoginSession) => void
}) {
  const [confirm, setConfirm] = useState<'confirm_session' | 'terminate' | null>(null)
  const label = session.device_model?.trim() || session.application_name?.trim() || '未知设备'
  const platform = [label, session.platform, session.system_version].join(' ')
  const DeviceIcon = /ipad|tablet/i.test(platform) ? Tablet : /iphone|android|ios/i.test(platform) ? Smartphone : Laptop
  const application = [session.application_name, session.application_version].filter(Boolean).join(' ')
  return <li className="login-device">
    <details>
      <summary>
        <DeviceIcon size={24} />
        <div className="native-request-meta">
          <div className="login-device-heading">
            <h4>{label}</h4>
            {session.is_current ? <span className="login-device-current">当前面板会话</span> : null}
            {session.is_unconfirmed ? <span className="login-device-pending">待确认</span> : null}
            {session.is_password_pending ? <span className="login-device-pending">等待两步验证</span> : null}
          </div>
          <small>{[application, session.location, session.ip_address].filter(Boolean).join(' · ')}</small>
          {session.last_active_date ? <small>最后活跃 <SessionTime timestamp={session.last_active_date} /></small> : null}
        </div>
        <ChevronDown size={17} />
      </summary>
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
    </details>
    {confirm ? <div className="info-member-confirm">
      <span>{confirm === 'terminate' ? '确认下线设备' : '确认是你本人登录了'}「{label}」？</span>
      <div>
        <button type="button" className={`button compact ${confirm === 'terminate' ? 'danger' : 'primary'}`}
          disabled={busy} onClick={() => onAction(confirm, session)}>{confirm === 'terminate' ? '确认下线' : '是我本人'}</button>
        <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
      </div>
    </div> : session.is_current === false ? <div className="modal-actions">
      {session.is_unconfirmed ? <button type="button" className="button primary compact" disabled={busy}
        onClick={() => setConfirm('confirm_session')}>确认此登录设备</button> : null}
      <button type="button" className="button text-danger compact" disabled={busy}
        onClick={() => setConfirm('terminate')}>结束指定设备会话</button>
    </div> : null}
  </li>
}

export function LoginDevices({ path, notify }: { path: string; notify: Notify }) {
  const [confirmOthers, setConfirmOthers] = useState(false)
  const [busy, setBusy] = useState(false)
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

  function refresh() {
    setPending(true)
    setConfirmOthers(false)
    setSessions([])
    setError('')
    setRetry((previous) => previous + 1)
  }

  async function perform(action: DeviceAction, target?: LoginSession) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/${action}`, { values: target ? { session_id: String(target.id) } : {}, confirmed: true })
      notify(action === 'terminate_others' ? '已结束其他所有设备会话' : action === 'terminate' ? '设备已下线' : '已确认此登录设备')
      refresh()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return <section className="login-devices" aria-label="登录设备详情">
    <div className="login-devices-toolbar">
      <small className="muted">{requestedAt ? <>查询时间 <SessionTime timestamp={requestedAt} /></> : null}</small>
      <button type="button" className="button secondary compact" disabled={pending || busy} onClick={refresh}>
        <RefreshCw size={15} />刷新设备
      </button>
    </div>
    {pending ? <p className="muted" role="status">正在读取登录设备…</p> : null}
    <Err message={error} />
    {sessions.length ? <ul className="login-device-list">
      {sessions.map((session) => <DeviceDetails key={session.id} session={session} busy={busy} onAction={perform} />)}
    </ul> : !pending && !error ? <Empty title="暂无登录设备" /> : null}
    {confirmOthers ? <div className="info-member-confirm">
      <span>确定结束除当前面板外的所有设备会话？</span>
      <div>
        <button type="button" className="button danger compact" disabled={busy} onClick={() => void perform('terminate_others')}>确认全部下线</button>
        <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirmOthers(false)}>取消</button>
      </div>
    </div> : <button type="button" className="button text-danger" disabled={busy || !sessions.some((item) => item.is_current === false)}
      onClick={() => setConfirmOthers(true)}>结束其他所有设备会话</button>}
  </section>
}
