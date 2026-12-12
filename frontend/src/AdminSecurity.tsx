import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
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
}
const date = (stamp: number) => new Date(stamp * 1000).toLocaleString()

export function AdminSecurity() {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="icon-button" title="登录安全" aria-label="登录安全" onClick={() => setOpen(true)}><ShieldCheck size={17} /></button>
    {open && <SecurityDialog close={() => setOpen(false)} />}
  </>
}

function SecurityDialog({ close }: { close: () => void }) {
  const [info, setInfo] = useState<Overview>()
  const [setup, setSetup] = useState<{ qr: string; key: string }>()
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
  return <Modal title="登录安全" description="仅管理面板登录，不影响 Telegram 账号。" onClose={close}>
    <div className="form" style={{ overflowWrap: 'anywhere' }}>
      <Err message={error} />
      {info && <>
        <strong>两步验证 · {info.enabled ? '已开启' : '未开启'}</strong>
        {!info.enabled && <form className="form" onSubmit={event => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          const password = fields.get('password')
          void run(async () => {
            if (!setup) setSetup(await post<{ qr: string; key: string }>('/security/enroll', { password }))
            else {
              await post('/security/confirm', { password, code: fields.get('code') })
              setSetup(undefined)
              await refresh()
            }
          })
        }}>
          <label>管理员密码<input name="password" required type="password" autoComplete="current-password" /></label>
          {setup && <>
            <span>请在 5 分钟内用验证器扫码，或手动添加下方密钥。请离线保管密钥。确认后会退出其他设备。</span>
            <img width="220" style={{ alignSelf: 'center' }} src={setup.qr} alt="验证器绑定二维码" />
            <code>{setup.key}</code>
            <label>动态验证码<input name="code" required pattern="[0-9]{6}" inputMode="numeric" maxLength={6} autoComplete="one-time-code" /></label>
          </>}
          <button className="button primary" disabled={busy}>{setup ? '验证并开启' : '生成绑定二维码'}</button>
        </form>}
        <strong>有效会话 · {info.devices.length}</strong>
        {info.devices.map(d => <div key={d.id}>
          <b>{d.current ? '本机 · ' : ''}{d.ip}</b> · {date(d.created)} 登录
          <div><small>{d.agent}</small></div>
          {!d.current && <button className="button secondary compact" disabled={busy} onClick={() => revoke(d.id)}>退出此设备</button>}
        </div>)}
        <button className="button secondary" disabled={busy} onClick={() => revoke('all')}>退出全部设备</button>
        <strong>最近登录记录</strong>
        {info.events.map((item, i) => <div key={i}>{labels[item.event]} · {item.ip}<br/><small>{date(item.ts)} · {item.agent}</small></div>)}
      </>}
    </div>
  </Modal>
}
