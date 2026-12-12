import { useEffect, useState } from 'react'
import { KeyRound, Monitor, ShieldCheck, ShieldOff } from 'lucide-react'
import { api, post, errorText } from './api'
import { Err, Modal } from './ui'

type Source = { ip: string; agent: string }
type Overview = {
  enabled: boolean
  devices: (Source & { current: number; id: string; created: number; expires_at: number })[]
  events: (Source & { ts: number; event: string })[]
}
const labels: Record<string, string> = {
  login: '登录成功', logout: '退出登录', failure: '登录失败', enroll: '开启两步验证', revoke: '撤销会话',
  replace: '更换验证器', disable: '关闭两步验证', factor_failure: '动态验证码校验失败',
}
const date = (stamp: number) => new Date(stamp * 1000).toLocaleString()

type Mode = 'overview' | 'enable' | 'replace' | 'disable'
type Setup = { qr: string; key: string }
type SecurityProps = { onChange: (enabled: boolean) => void }

export function AdminSecurity({ onChange }: SecurityProps) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="icon-button" title="登录安全" aria-label="登录安全" onClick={() => setOpen(true)}><ShieldCheck size={17} /></button>
    {open && <SecurityDialog onChange={onChange} close={() => setOpen(false)} />}
  </>
}

function SecurityDialog({ close, onChange }: SecurityProps & { close: () => void }) {
  const [info, setInfo] = useState<Overview>()
  const [mode, setMode] = useState<Mode>('overview')
  const [setup, setSetup] = useState<Setup>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function refresh() { setInfo(await api<Overview>('/security')) }
  useEffect(() => { void refresh().catch(e => setError(errorText(e))) }, [])

  async function run(action: () => Promise<void>) {
    setError('')
    setBusy(true)
    try { await action() }
    catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  function revoke(id: string) {
    if (id === 'all' && !window.confirm('将退出所有管理面板会话，包括当前设备。继续吗？')) return
    void run(async () => {
      await api('/security/devices/' + id, { method: 'DELETE' })
      if (id === 'all') window.dispatchEvent(new Event('panel-session-expired'))
      else await refresh()
    })
  }
  function start(next: Mode) {
    setNotice('')
    setError('')
    setMode(next)
  }
  function cancel(dismiss: boolean) {
    if (busy) return
    if (!setup) {
      if (dismiss) close()
      else start('overview')
      return
    }
    void run(async () => {
      await api('/security/enroll', { method: 'DELETE' })
      setSetup(undefined)
      if (dismiss) close()
      else start('overview')
    })
  }
  async function submit(fields: FormData) {
    const credentials = { password: fields.get('password'), code: fields.get('code') || '' }
    if (mode !== 'disable' && !setup) {
      setSetup(await post<Setup>('/security/enroll', { ...credentials, replace: mode === 'replace' }))
      return
    }
    const enabled = mode !== 'disable'
    await post(enabled ? '/security/confirm' : '/security/disable', credentials)
    setSetup(undefined)
    setMode('overview')
    setNotice(mode === 'disable' ? '已关闭两步验证并删除验证器绑定。' : mode === 'replace' ? '已更换验证器，原绑定已失效。' : '已开启面板两步验证。')
    setInfo((prior) => prior && { ...prior, enabled, devices: prior.devices.filter((device) => device.current) })
    onChange(enabled)
    await refresh()
  }
  const disabling = mode === 'disable'
  return <Modal title="登录安全" description="仅管理面板管理员登录，不影响 Telegram 账号。" onClose={() => cancel(true)}>
    <div className="form panel-security">
      <Err message={error} />
      {notice ? <div className="security-notice" role="status">{notice}</div> : null}
      {!info && !error ? <p className="muted">正在读取登录安全设置…</p> : null}
      {info && <>
        <section className="native-subcard form">
          <div className="native-status-row">
            <strong><ShieldCheck size={19} />面板两步验证</strong>
            <span className={`member-role-badge${info.enabled ? ' admin' : ''}`}>{info.enabled ? '已开启' : '未开启'}</span>
          </div>
          {mode === 'overview' ? <>
            <p className="muted">{info.enabled ? '登录管理面板时，需要管理员密码和验证器生成的六位动态验证码。'
              : '绑定验证器后，每次登录面板都需要输入动态验证码。'}</p>
            <div className="security-actions">
              {info.enabled ? <>
                <button className="button secondary compact" disabled={busy} onClick={() => start('replace')}><KeyRound size={15} />更换验证器</button>
                <button className="button text-danger compact" disabled={busy} onClick={() => start('disable')}>关闭两步验证</button>
              </> : <button className="button primary compact" disabled={busy} onClick={() => start('enable')}><KeyRound size={15} />添加验证器</button>}
            </div>
          </> : <form className="form" onSubmit={(event) => {
            event.preventDefault()
            const fields = new FormData(event.currentTarget)
            void run(() => submit(fields))
          }}>
            {disabling ? <div className="security-warning" role="alert">
              <strong><ShieldOff size={17} />关闭并删除验证器绑定？</strong>
              <p>之后只需管理员密码即可登录面板。重新开启时需扫码添加新的绑定。</p>
            </div> : mode === 'replace' ? <p>新验证器验证成功后，旧绑定才会失效。</p> : null}
            <label>管理员密码<input name="password" required type="password" autoComplete="current-password" readOnly={!!setup} /></label>
            {setup ? <div className="security-setup">
              <p>请在 5 分钟内用新验证器扫码。</p>
              <img width="190" height="190" src={setup.qr} alt="验证器绑定二维码" />
              <details><summary>无法扫码？查看手动添加密钥</summary><code>{setup.key}</code><p>请离线保管密钥，不要发送给他人。</p></details>
            </div> : null}
            {setup || info.enabled ? <label key={setup ? 'new' : 'current'}>{setup ? '新验证器动态验证码' : '当前动态验证码'}
              <input name="code" required pattern="[0-9]{6}" inputMode="numeric" maxLength={6}
                autoComplete="one-time-code" placeholder="6 位数字" />
            </label> : null}
            <small className="muted">操作成功后，其他设备将退出管理面板。</small>
            <div className="modal-actions">
              <button type="button" className="button secondary" disabled={busy} onClick={() => cancel(false)}>取消</button>
              <button type="submit" className={`button ${disabling ? 'danger' : 'primary'}`} disabled={busy}>
                {busy ? '处理中…' : disabling ? '确认关闭两步验证' : !setup ? '生成绑定二维码' : mode === 'replace' ? '验证并更换' : '验证并开启'}
              </button>
            </div>
          </form>}
        </section>
        {mode === 'overview' ? <>
          <div className="native-status-row">
            <strong><Monitor size={17} />有效会话 · {info.devices.length}</strong>
            <button className="button text-danger compact" disabled={busy} onClick={() => revoke('all')}>退出全部设备</button>
          </div>
          <div className="security-list">{info.devices.map(d => <div key={d.id}>
            <div className="native-status-row">
              <b>{d.current ? '本机 · ' : ''}{d.ip}</b>
              {!d.current && <button className="button secondary compact" disabled={busy} onClick={() => revoke(d.id)}>退出此设备</button>}
            </div>
            <small className="muted">{date(d.created)} 登录 · {d.agent}</small>
          </div>)}</div>
          <details><summary>最近登录记录</summary>
            <div className="security-list">{info.events.map((item, i) => <div key={i}>
              <b>{labels[item.event] || item.event} · {item.ip}</b><br/><small className="muted">{date(item.ts)} · {item.agent}</small>
            </div>)}</div>
          </details>
        </> : null}
      </>}
    </div>
  </Modal>
}
