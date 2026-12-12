import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { KeyRound, Mail, ShieldCheck, ShieldOff } from 'lucide-react'
import { errorText, post, type Notify } from './api'
import { Err } from './ui'

type PasswordState = {
  has_password: boolean
  password_hint?: string
  has_recovery_email_address?: boolean
  has_passport_data?: boolean
  recovery_email_address_code_info?: { email_address_pattern?: string }
}
type Section = 'password' | 'email' | 'recover' | 'disable' | 'removeEmail'

export function TwoStepVerification({ path, notify }: { path: string; notify: Notify }) {
  const [state, setState] = useState<PasswordState | null>(null)
  const [section, setSection] = useState<Section>('password')
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [hint, setHint] = useState('')
  const [email, setEmail] = useState('')
  const [address, setAddress] = useState('')
  const [emailCode, setEmailCode] = useState('')
  const [code, setCode] = useState('')
  const [verified, setVerified] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const result = await post<PasswordState>(`${path}/actions/password_state`)
      if (typeof result.has_password !== 'boolean') throw new Error('无法读取两步验证状态')
      setState(result)
      return result
    } catch (failure) { setState(null); setError(errorText(failure)) }
  }, [path])
  useEffect(() => { void load() }, [load])

  function open(next: Section) {
    setError(''); setCurrent(''); setPassword(''); setHint(''); setEmail('')
    setAddress(''); setCode(''); setVerified(false); setSection(next)
  }

  async function run(action: string, values: object, message: string, refresh = false) {
    if (busy) return
    setBusy(true); setError('')
    try {
      const result = await post<Partial<PasswordState> & { recovery_email_address?: string }>(
        `${path}/actions/${action}`, { values, confirmed: refresh || action === 'recover_request' })
      if (action === 'recovery_read') setAddress(result.recovery_email_address || '未设置')
      if (action === 'recover_verify') setVerified(true)
      if (refresh) {
        setEmailCode('')
        open('password')
        const updated = typeof result.has_password === 'boolean' ? result as PasswordState : await load()
        if (!updated) return
        setState(updated)
        if ((section === 'disable' && updated.has_password) ||
            (section === 'removeEmail' && updated.has_recovery_email_address)) {
          setError('Telegram 尚未确认移除，请核对当前状态。')
          return
        }
      }
      if (message) notify(message)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  const enabled = state?.has_password
  const hasEmail = state?.has_recovery_email_address
  const pending = state?.recovery_email_address_code_info
  const removing = section === 'disable' || section === 'removeEmail'

  function submit(event: FormEvent) {
    event.preventDefault()
    if (section === 'recover') {
      void run('recover_password', { recovery_code: code.trim(), new_password: password, new_hint: hint.trim() },
        '已重置两步验证密码', true)
    } else if (section === 'email' || section === 'removeEmail') {
      void run('recovery_email', { password: current, new_recovery_email_address: removing ? '' : email.trim(), remove: removing },
        removing ? '已移除恢复邮箱' : '已提交恢复邮箱，请查收验证码', true)
    } else {
      void run('password', {
        old_password: current, new_password: removing ? '' : password, new_hint: removing ? '' : hint.trim(),
        new_recovery_email_address: removing ? '' : email.trim(), remove: removing,
      }, removing ? '已关闭两步验证' : email.trim() ? '已提交设置，请验证恢复邮箱' : enabled ? '已更新密码' : '已开启两步验证', true)
    }
  }

  if (!state) return error ? <div className="form"><Err message={error} />
    <button className="button secondary" onClick={() => void load()}>重新读取验证状态</button>
  </div> : <p className="muted">正在读取验证状态…</p>

  const submitText = section === 'disable' ? '确认关闭两步验证' : section === 'removeEmail' ? '确认移除恢复邮箱'
    : section === 'recover' ? '重置两步验证密码' : section === 'email' ? (hasEmail ? '更改邮箱' : '添加邮箱')
      : enabled ? '更新两步验证密码' : '开启两步验证'
  return <div className="form verification-panel">
    <div className="native-subcard form">
      <div className="native-status-row">
        <strong>{enabled ? <ShieldCheck size={20} /> : <KeyRound size={20} />}Telegram 两步验证状态</strong>
        <span className={`member-role-badge${enabled ? ' admin' : ''}`}>{enabled ? '已开启' : pending ? '等待验证' : '未开启'}</span>
      </div>
      {state.password_hint ? <small className="muted">当前提示　{state.password_hint}</small> : null}
      <small className="muted">{enabled ? `恢复邮箱　${hasEmail ? '已设置' : pending ? '待验证' : '未设置'}` : '设置后，在新设备登录时还需要输入这个密码。'}</small>
      {enabled && !removing ? <div className="preset-pills">
        <button type="button" className={`preset-pill${section === 'password' ? ' active' : ''}`}
          disabled={busy} onClick={() => open('password')}>修改密码</button>
        <button type="button" className={`preset-pill${section === 'email' ? ' active' : ''}`}
          disabled={busy} onClick={() => open('email')}>管理恢复邮箱</button>
        {hasEmail ? <button type="button" className={`preset-pill${section === 'recover' ? ' active' : ''}`}
          disabled={busy} onClick={() => open('recover')}>通过恢复邮箱找回密码</button> : null}
      </div> : null}
    </div>
    <Err message={error} />
    {pending && !removing ? <form className="native-subcard form" onSubmit={(event) => {
      event.preventDefault()
      void run('recovery_confirm', { code: emailCode.trim() }, '恢复邮箱已验证', true)
    }}>
      <strong><Mail size={17} />验证恢复邮箱</strong>
      <small className="muted">请输入发送至{pending.email_address_pattern || '新恢复邮箱'}的验证码，完成设置。</small>
      <div className="native-inline-create">
        <input aria-label="恢复邮箱验证码" autoComplete="one-time-code" placeholder="输入恢复邮箱验证码…" required disabled={busy}
          value={emailCode} onChange={(event) => setEmailCode(event.target.value)} />
        <button className="button primary compact" disabled={busy || !emailCode.trim()}>验证邮箱</button>
        <button type="button" className="button secondary compact" disabled={busy}
          onClick={() => void run('recovery_resend', {}, '已重发恢复邮箱验证码')}>重发验证码</button>
      </div>
    </form> : null}
    {pending && !enabled ? null : <form key={section} className="form" onSubmit={submit}>
      {removing ? <div className="verification-warning" role="alert">
        <strong><ShieldOff size={18} />{section === 'disable' ? '关闭两步验证并删除密码？' : '移除恢复邮箱？'}</strong>
        <p>{section === 'disable' ? '关闭后，新设备登录将不再要求这个密码。你可以随时重新设置两步验证。'
          : '两步验证会保持开启。如果忘记密码，将无法通过这个邮箱找回。'}</p>
        {section === 'disable' && state.has_passport_data ? <p>此账号有 Telegram Passport 数据，删除密码可能导致这些数据丢失。</p> : null}
      </div> : null}
      {enabled && section !== 'recover' ? <label>当前两步验证密码<input type="password" autoComplete="current-password"
        required disabled={busy} value={current} onChange={(event) => { setCurrent(event.target.value); setAddress('') }} /></label> : null}
      {section === 'email' ? <>
        <div className="native-inline-create">
          <button type="button" className="button secondary compact" disabled={busy || !current}
            onClick={() => void run('recovery_read', { password: current }, '')}>查看当前恢复邮箱</button>
          {address ? <small className="muted">当前邮箱　{address}</small> : null}
        </div>
        <label>新恢复邮箱<input type="email" required disabled={busy} placeholder="输入新的恢复邮箱…" value={email}
          onChange={(event) => setEmail(event.target.value)} /></label>
      </> : null}
      {section === 'recover' ? <>
        <div><button type="button" className="button secondary compact" disabled={busy}
          onClick={() => { setVerified(false); setCode(''); void run('recover_request', {}, '已发送恢复验证码') }}>1. 发送恢复验证码到邮箱</button></div>
        <div className="native-inline-create">
          <input required aria-label="密码恢复验证码" placeholder="2. 输入邮箱收到的恢复验证码…" value={code} disabled={busy}
            onChange={(event) => { setVerified(false); setCode(event.target.value) }} />
          <button type="button" className="button secondary compact" disabled={busy || !code.trim()}
            onClick={() => void run('recover_verify', { recovery_code: code.trim() }, '验证码核对通过')}>核对验证码</button>
        </div>
      </> : null}
      {section === 'password' || section === 'recover' ? <>
        <label>{section === 'recover' ? '3. 新密码' : '新密码'}<input type="password" required autoComplete="new-password"
          disabled={busy} value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        <label>密码提示（可选）<input value={hint} disabled={busy} onChange={(event) => setHint(event.target.value)} /></label>
        {!enabled ? <label>恢复邮箱（可选）<input type="email" value={email} disabled={busy}
          onChange={(event) => setEmail(event.target.value)} /></label> : null}
      </> : null}
      <div className="modal-actions">
        {removing ? <button type="button" className="button secondary" disabled={busy}
          onClick={() => open(section === 'disable' ? 'password' : 'email')}>取消</button> : null}
        {enabled && section === 'password' ? <button type="button" className="button text-danger" disabled={busy}
          onClick={() => open('disable')}>关闭两步验证</button> : null}
        {hasEmail && section === 'email' ? <button type="button" className="button text-danger" disabled={busy}
          onClick={() => open('removeEmail')}>移除恢复邮箱</button> : null}
        <button className={`button ${removing ? 'danger' : 'primary'}`}
          disabled={busy || (section === 'recover' && !verified) || (removing && !current)}>{submitText}</button>
      </div>
    </form>}
  </div>
}
