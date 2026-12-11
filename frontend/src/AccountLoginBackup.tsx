import { useState, type FormEvent } from 'react'
import { apiResponse, errorText, post, type Account } from './api'
import { Err, Modal } from './ui'

const MAX_BACKUP_BYTES = 32 * 1024 * 1024 + 8192 + 128

function readBackup(file: File): Promise<string> {
  if (!file.size || file.size > MAX_BACKUP_BYTES) throw new Error('请选择不超过 32 MiB 的备份文件')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1])
    reader.onerror = () => reject(new Error('无法读取备份文件'))
    reader.readAsDataURL(file)
  })
}

async function downloadBackup(account: Account, credentials: { admin_password: string; passphrase: string }) {
  const response = await apiResponse(`/accounts/${account.id}/login-backup`, {
    method: 'POST', body: JSON.stringify(credentials),
  })
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = response.headers.get('Content-Disposition')?.match(/filename="([a-zA-Z0-9.-]+)"/)?.[1] ?? 'telegram-login.tgbackup'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function AccountLoginBackup({ account, onClose, onComplete }: {
  account?: Account; onClose: () => void; onComplete: (account?: Account) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const values = new FormData(event.currentTarget)
    const credentials = { admin_password: String(values.get('admin_password')), passphrase: String(values.get('passphrase')) }
    setError('')
    setBusy(true)
    try {
      if (account) {
        if (credentials.passphrase !== values.get('confirm_passphrase')) throw new Error('两次输入的备份密码不一致')
        await downloadBackup(account, credentials)
        onComplete()
      } else {
        const file = values.get('backup')
        if (!(file instanceof File)) throw new Error('请选择登录备份文件')
        const restored = await post<Account>('/accounts/restore-login', { ...credentials, backup: await readBackup(file) })
        onComplete(restored)
      }
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return <Modal title={account ? '备份登录凭据' : '还原登录凭据'} description={account?.name} onClose={() => { if (!busy) onClose() }}>
    <form className="form" onSubmit={submit}>
      <p className="muted">{account ? '备份时会短暂断开此账号，原来在线的会话会自动重新连接。请妥善保管备份文件和密码。'
        : '还原会添加账号。已有账号会受到保护。恢复后请绑定代理出口，再连接会话。'}</p>
      {account ? null : <label>备份文件<input type="file" name="backup" accept=".tgbackup" required disabled={busy} /></label>}
      <label>面板管理员密码<input type="password" name="admin_password" autoComplete="current-password" required maxLength={200} disabled={busy} /></label>
      <label>{account ? '设置备份密码' : '备份密码'}<input type="password" name="passphrase" autoComplete={account ? 'new-password' : 'off'}
        required minLength={12} maxLength={200} disabled={busy} /></label>
      {account ? <label>确认备份密码<input type="password" name="confirm_passphrase" autoComplete="new-password"
        required minLength={12} maxLength={200} disabled={busy} /></label> : null}
      <Err message={error} />
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? '处理中…' : account ? '下载加密备份' : '还原账号'}</button>
      </div>
    </form>
  </Modal>
}
