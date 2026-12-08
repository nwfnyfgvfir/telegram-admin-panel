import { useState } from 'react'
import { LockKeyhole, Phone } from 'lucide-react'
import { errorText, post, type Account } from './api'
import { Err } from './ui'

export function TelegramLogin({ account, path, connecting, error, onConnect, onSettings, onUpdate }: {
  account: Account; path: string; connecting: boolean; error: string; onConnect: () => Promise<void>
  onSettings: () => void; onUpdate: (value: Account) => void
}) {
  const [value, setValue] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const auth = account.auth?.['@type']
  const step = auth === 'authorizationStateWaitCode' ? 'code' : auth === 'authorizationStateWaitPassword' ? 'password'
    : auth === 'authorizationStateWaitEmailAddress' ? 'email' : auth === 'authorizationStateWaitEmailCode' ? 'email_code' : 'phone'
  const labels = { code: '验证码', password: '两步验证密码', phone: '手机号（含国家或地区代码）', email: '登录邮箱', email_code: '邮箱验证码' }
  async function submit(action: string = step) {
    setBusy(true)
    setFailure('')
    try { onUpdate(await post<Account>(`${path}/auth`, { step: action, value })); setValue('') }
    catch (error) { setFailure(errorText(error)) }
    finally { setBusy(false) }
  }
  const ready = account.status === 'authorization' && [
    'authorizationStateWaitPhoneNumber', 'authorizationStateWaitCode', 'authorizationStateWaitPassword',
    'authorizationStateWaitEmailAddress', 'authorizationStateWaitEmailCode',
  ].includes(auth ?? '')
  return <div className="auth-stage">
    <div className="empty-mark"><LockKeyhole size={23} /></div>
    <h2>{account.status === 'blocked' ? '会话已暂停' : '登录 Telegram'}</h2>
    <p>{account.reason || (account.gateway_id ? '先确认账号出口，再完成 Telegram 授权。' : '登录前需要为此账号绑定 Resin 网关。')}</p>
    <Err message={failure || error} />
    {auth === 'authorizationStateWaitOtherDeviceConfirmation' ? <div className="qr-auth">
      <img key={account.auth?.link} alt="Telegram 登录二维码" src={`/api${path}/auth/qr`} />
      <p>在已登录的 Telegram 客户端中选择「设备」，扫描此二维码。</p>
    </div> : ready ? <form className="form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
      <label>{labels[step]}<input required value={value} type={step === 'password' ? 'password' : step === 'email' ? 'email' : 'text'}
        inputMode={step === 'phone' ? 'tel' : step.endsWith('code') ? 'numeric' : 'text'}
        onChange={(event) => setValue(event.target.value)} placeholder={step === 'phone' ? '+86' : undefined} /></label>
      {account.auth?.password_hint ? <p className="muted">密码提示 · {account.auth.password_hint}</p> : null}
      <div className="modal-actions">{step === 'phone' ? <button type="button" className="button secondary" onClick={() => void submit('qr')} disabled={busy}>扫码登录</button> : null}
        {step === 'code' ? <button type="button" className="button secondary" onClick={() => void submit('resend')} disabled={busy}>重新获取验证码</button> : null}
        <button className="button primary" disabled={busy}><Phone size={15} />继续</button></div>
    </form> : auth === 'authorizationStateWaitRegistration' || auth === 'authorizationStateWaitPremiumPurchase' ? (
      <p>请先在官方客户端完成账号注册或验证，再通过已登录设备扫码接入。</p>
    ) : <div className="modal-actions"><button className="button secondary" onClick={onSettings}>账号与代理设置</button>
      <button className="button primary" disabled={connecting || account.status === 'connecting' || account.status === 'queued'} onClick={() => void onConnect()}>
        {account.status === 'queued' ? '排队中' : connecting || account.status === 'connecting' ? '连接中…' : '连接会话'}</button></div>}
  </div>
}
