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

async function downloadBackup(path: string, body: object, fallback: string) {
  const response = await apiResponse(path, { method: 'POST', body: JSON.stringify(body) })
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = response.headers.get('Content-Disposition')?.match(/filename="([a-zA-Z0-9.-]+)"/)?.[1] ?? fallback
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function AccountLoginBackup({ account, accountIds, onClose, onComplete }: {
  account?: Account; accountIds?: string[]; onClose: () => void; onComplete: (account?: Account) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const exporting = Boolean(account || accountIds?.length)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const values = new FormData(event.currentTarget)
    const credentials = { admin_password: String(values.get('admin_password')), passphrase: String(values.get('passphrase')) }
    setError('')
    setBusy(true)
    try {
      if (exporting) {
        if (credentials.passphrase !== values.get('confirm_passphrase')) throw new Error('两次输入的备份密码不一致')
        if (account) {
          await downloadBackup(`/accounts/${account.id}/login-backup`, credentials, 'telegram-login.tgbackup')
        } else {
          await downloadBackup('/accounts/login-backups', { ...credentials, account_ids: accountIds }, 'telegram-logins.zip')
        }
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

  return <Modal title={accountIds ? '批量备份登录凭据' : account ? '备份登录凭据' : '还原登录凭据'}
    description={accountIds ? `已选择 ${accountIds.length} 个账号` : account?.name} onClose={() => { if (!busy) onClose() }}>
    <form className="form" onSubmit={submit}>
      <p className="muted">{accountIds ? '逐个备份所选账号，原来在线的会话会自动重新连接。ZIP 内含独立加密的备份文件和备份结果。'
        : account ? '备份时会短暂断开此账号，原来在线的会话会自动重新连接。请妥善保管备份文件和密码。'
        : '还原会添加账号。已有账号会受到保护。恢复后请绑定代理出口，再连接会话。'}</p>
      {exporting ? null : <label>备份文件<input type="file" name="backup" accept=".tgbackup" required disabled={busy} /></label>}
      <label>面板管理员密码<input type="password" name="admin_password" autoComplete="current-password" required maxLength={200} disabled={busy} /></label>
      <label>{exporting ? '设置备份密码' : '备份密码'}<input type="password" name="passphrase" autoComplete={exporting ? 'new-password' : 'off'}
        required minLength={12} maxLength={200} disabled={busy} /></label>
      {exporting ? <label>确认备份密码<input type="password" name="confirm_passphrase" autoComplete="new-password"
        required minLength={12} maxLength={200} disabled={busy} /></label> : null}
      <Err message={error} />
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? (exporting ? '正在生成备份…' : '正在还原…') : exporting ? '下载加密备份' : '还原账号'}</button>
      </div>
    </form>
  </Modal>
}
