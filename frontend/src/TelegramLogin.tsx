import { useState } from 'react'
import { LockKeyhole, Phone, QrCode } from 'lucide-react'
import { errorText, post, type Account } from './api'
import { Err } from './ui'

export function TelegramLogin({ account, path, connecting, error, onConnect, onSettings, onUpdate }: {
  account: Account; path: string; connecting: boolean; error: string; onConnect: () => Promise<void>
  onSettings: () => void; onUpdate: (value: Account) => void
}) {
  const [value, setValue] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const [recovery, setRecovery] = useState(false)
  const [newPassword, setNewPassword] = useState('')
  const [hint, setHint] = useState('')
  const auth = account.auth?.['@type']
  const step = auth === 'authorizationStateWaitCode' ? 'code' : auth === 'authorizationStateWaitPassword' ? 'password'
    : auth === 'authorizationStateWaitEmailAddress' ? 'email' : auth === 'authorizationStateWaitEmailCode' ? 'email_code' : 'phone'
  const labels = { code: '验证码', password: '两步验证密码', phone: '手机号（含国家或地区代码）', email: '登录邮箱', email_code: '邮箱验证码' }
  async function submit(action: string = step) {
    setBusy(true)
    setFailure('')
    try {
      const fields = action === 'recover' ? { value, new_password: newPassword, hint } : action === step ? { value } : {}
      const state = await post<Account>(`${path}/auth`, { step: action, ...fields })
      onUpdate(state)
      setValue('')
      if (action === 'recover_request') setRecovery(true)
      if (action === 'recover' || action === 'qr' || action === 'switch_phone') { setRecovery(false); setNewPassword(''); setHint('') }
    }
    catch (error) { setFailure(errorText(error)) }
    finally { setBusy(false) }
  }
  const ready = account.status === 'authorization' && [
    'authorizationStateWaitPhoneNumber', 'authorizationStateWaitCode', 'authorizationStateWaitPassword',
    'authorizationStateWaitEmailAddress', 'authorizationStateWaitEmailCode',
  ].includes(auth ?? '')
  const scanning = account.status === 'authorization' && auth === 'authorizationStateWaitOtherDeviceConfirmation'
  const needsVerification = account.status === 'authorization' &&
    (auth === 'authorizationStateWaitRegistration' || auth === 'authorizationStateWaitPremiumPurchase')
  const preparing = account.status === 'authorization' && !ready && !scanning && !needsVerification
  const paused = account.status === 'blocked' || account.status === 'worker_error'
  return <div className="auth-stage">
    <div className="empty-mark"><LockKeyhole size={23} /></div>
    <h2>{paused ? '会话已暂停' : '登录 Telegram'}</h2>
    <p>{account.reason || (account.gateway_id || account.proxy_node_id ? '通过所选代理连接 Telegram，按提示完成授权。' : '登录前需要为此账号绑定代理出口。')}</p>
    <Err message={failure || error} />
    {ready || scanning || needsVerification ? <div className="auth-methods" role="group" aria-label="登录方式">
      <button className={`button ${scanning ? 'secondary' : 'primary'}`} type="button" aria-pressed={!scanning} disabled={busy}
        onClick={() => { if (scanning) void submit('switch_phone') }}><Phone size={16} />手机号登录</button>
      <button className={`button ${scanning ? 'primary' : 'secondary'}`} type="button" aria-pressed={scanning} disabled={busy}
        onClick={() => { if (!scanning) void submit('qr') }}><QrCode size={16} />扫码登录</button>
    </div> : null}
    {scanning ? <div className="qr-auth">
      <img key={account.auth?.link} alt="Telegram 登录二维码" src={`/api${path}/auth/qr`} />
      <p>在已登录的 Telegram 客户端中选择「设备」，扫描此二维码。</p>
    </div> : ready && recovery && step === 'password' ? <form className="form" onSubmit={(event) => {
      event.preventDefault()
      void submit('recover')
    }}>
      <p>Telegram 已向恢复邮箱{account.auth?.recovery_email_address_pattern ? `（${account.auth.recovery_email_address_pattern}）` : ''}发送验证码。</p>
      <label>恢复验证码<input inputMode="numeric" required value={value} onChange={(event) => setValue(event.target.value)} /></label>
      <label>新的两步验证密码<input type="password" autoComplete="new-password" required value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></label>
      <label>密码提示<input value={hint} onChange={(event) => setHint(event.target.value)} /></label>
      <div className="modal-actions"><button type="button" className="button secondary" onClick={() => { setRecovery(false); setValue(''); setNewPassword(''); setHint('') }}>返回</button>
        <button className="button primary" disabled={busy}>恢复登录</button></div>
    </form> : ready ? <form className="form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <label>{labels[step]}<input required value={value} type={step === 'password' ? 'password' : step === 'email' ? 'email' : 'text'}
        inputMode={step === 'phone' ? 'tel' : step.endsWith('code') ? 'numeric' : 'text'}
        onChange={(event) => setValue(event.target.value)} placeholder={step === 'phone' ? '+86' : undefined} /></label>
      {account.auth?.password_hint ? <p className="muted">密码提示 · {account.auth.password_hint}</p> : null}
      <div className="modal-actions">
        {step === 'code' ? <button type="button" className="button secondary" onClick={() => void submit('resend')} disabled={busy}>重新获取验证码</button> : null}
        {step === 'password' && account.auth?.has_recovery_email_address ? <button type="button" className="button secondary"
          onClick={() => void submit('recover_request')} disabled={busy}>发送恢复验证码</button> : null}
        <button className="button primary" disabled={busy}>继续</button></div>
    </form> : needsVerification ? (
      <p>请先在官方客户端完成账号注册或验证，再通过已登录设备扫码接入。</p>
    ) : preparing ? <p role="status">正在准备登录会话…</p> : <div className="modal-actions"><button className="button secondary" onClick={onSettings}>账号与代理设置</button>
      <button className="button primary" disabled={connecting || account.status === 'connecting' || account.status === 'queued'} onClick={() => void onConnect()}>
        {account.status === 'queued' ? '排队中' : connecting || account.status === 'connecting' ? '连接中…' : '连接会话'}</button></div>}
  </div>
}
