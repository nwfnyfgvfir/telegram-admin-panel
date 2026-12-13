import { useEffect, useState } from 'react'
import { CheckCircle2, FileText, Film, FolderClock, HardDrive, Image, Images, Music, RefreshCw, Search, Sticker, Trash2 } from 'lucide-react'
import { api, errorText, post, type Account } from './api'
import { Avatar, Empty, Err, Modal, StatusPill, TriCheckbox } from './ui'
import './Storage.css'

const categories = [
  { id: 'photos', name: '照片', icon: Image, color: '#3588d6' },
  { id: 'videos', name: '视频与视频消息', icon: Film, color: '#826ada' },
  { id: 'documents', name: '文档与文件', icon: FileText, color: '#da9233' },
  { id: 'audio', name: '音乐与语音', icon: Music, color: '#cf6193' },
  { id: 'stickers', name: '贴纸与动图', icon: Sticker, color: '#23a979' },
  { id: 'previews', name: '头像与缩略图', icon: Images, color: '#329bae' },
  { id: 'uploads', name: '过期上传与转码文件', icon: FolderClock, color: '#8993a6' },
] as const

type Category = typeof categories[number]['id']
type Usage = { size: number; count: number; failed?: number }
type Report = Record<Category, Usage>

function bytes(value: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${units[unit]}`
}

export function Storage({ accounts, preferred, onOpen }: {
  accounts: Account[]; preferred: string | null; onOpen: (account: Account) => void
}) {
  const [selected, setSelected] = useState(preferred ?? accounts.find(a => a.status === 'online')?.id ?? accounts[0]?.id)
  const [query, setQuery] = useState('')
  const account = accounts.find(a => a.id === selected) ?? accounts[0]
  const results = accounts.filter(a => [a.name, a.grouping, a.username, a.telegram_name].some(
    text => text?.toLowerCase().includes(query.trim().toLowerCase())))
  return <>
    <div className="page-title"><div><h1>存储空间</h1><p>按账号管理服务器上的 Telegram 媒体缓存和过期上传。</p></div></div>
    {account ? <div className="storage-layout">
      <aside className="panel storage-accounts" aria-label="选择清理账号">
        <label className="search-field"><Search size={16} />
          <input type="search" aria-label="搜索存储账号" placeholder="搜索账号或分组" value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        <div className="storage-list">
          {results.map(item => <button key={item.id} type="button" aria-pressed={account.id === item.id}
            onClick={() => setSelected(item.id)}>
            <Avatar name={item.name} circle small />
            <span><strong>{item.name}</strong><small>{item.grouping || item.username || '未分组'}</small></span>
            <StatusPill status={item.status} />
          </button>)}
          {!results.length && <p className="muted">未找到匹配账号</p>}
        </div>
      </aside>
      {account.status === 'online' ? <StorageDetail key={account.id + ':' + account.telegram_id} account={account} /> :
        <section className="panel storage-offline">
          <HardDrive size={30} /><h2>{account.name}</h2><StatusPill status={account.status} />
          <p>账号在线后即可查看和清理缓存。</p>
          <button className="button secondary" onClick={() => onOpen(account)}>打开 Telegram 对话</button>
        </section>}
    </div> : <Empty title="添加账号后即可管理存储空间" />}
  </>
}

function StorageDetail({ account }: { account: Account }) {
  const path = `/accounts/${account.id}/storage`
  const [report, setReport] = useState<Report>()
  const [revision, setRevision] = useState(0)
  const [checked, setChecked] = useState<Category[]>([])
  const [confirm, setConfirm] = useState(false)
  const [loading, setLoading] = useState(true)
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState('')
  const [removed, setRemoved] = useState<Usage>()

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void api<Report>(path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setReport(data) })
      .catch(e => { if (!controller.signal.aborted) setError(errorText(e)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path, revision])

  function refresh() {
    setChecked([])
    setReport(undefined)
    setRevision(value => value + 1)
  }

  async function clear() {
    if (clearing || !checked.length) return
    setClearing(true)
    setError('')
    setRemoved(undefined)
    try {
      setRemoved(await post<Usage>(path + '/clear', { categories: checked, confirmed: true }))
    } catch (e) { setError(errorText(e) + '。请核对最新统计后再试。') }
    finally {
      setConfirm(false)
      setClearing(false)
      refresh()
    }
  }

  const rows = report ? categories.map(item => ({ ...item, ...report[item.id] })) : []
  const available = rows.filter(item => item.count > 0)
  const selected = available.filter(item => checked.includes(item.id))
  const total = rows.reduce((sum, item) => sum + item.size, 0)
  const amount = selected.reduce((sum, item) => sum + item.size, 0)
  return <section className="panel storage-detail" aria-label="账号存储详情">
    <header><div><h2>{account.name}</h2>
      <small>{[account.username && '@' + account.username.replace(/^@/, ''), account.telegram_id].filter(Boolean).join(' · ')}</small></div>
      <button className="button secondary compact" disabled={loading || clearing}
        onClick={() => { setRemoved(undefined); setError(''); refresh() }}><RefreshCw size={15} />刷新统计</button>
    </header>
    {removed && <p className="storage-feedback" role="status"><CheckCircle2 size={17} />
      已清理 {removed.count} 个文件，释放 {bytes(removed.size)}{removed.failed ? `，另有 ${removed.failed} 项未能处理` : ''}
    </p>}
    <Err message={error} />
    {loading ? <p className="storage-loading" role="status">正在统计存储空间…</p> : report && <>
      <div className="storage-total"><small>可清理空间</small><strong>{bytes(total)}</strong>
        <div className="storage-meter" aria-hidden="true">{total > 0 && available.map(item =>
          <span key={item.id} style={{ flexGrow: item.size, background: item.color }} />)}</div>
      </div>
      <div className="storage-legend">
        {available.length ? <label className="check-line"><TriCheckbox aria-label="全选可清理类型"
          checked={selected.length === available.length} indeterminate={selected.length > 0 && selected.length < available.length}
          onChange={e => setChecked(e.target.checked ? available.map(item => item.id) : [])} />全选</label> : <span>暂无可清理文件</span>}
        <span>占用空间</span>
      </div>
      {rows.map(({ id, name, icon: Icon, color, count, size }) => <label className="storage-row" key={id}>
        <input className="selection-checkbox" type="checkbox" aria-label={name} disabled={!count}
          checked={checked.includes(id)} onChange={e => setChecked(e.target.checked ? [...checked, id] : checked.filter(key => key !== id))} />
        <Icon size={18} color={color} />
        <span>{name}<small>{count.toLocaleString()} 个文件{id === 'uploads' ? ' · 7 天以上未使用' : ''}</small></span>
        <strong>{bytes(size)}</strong>
      </label>)}
      {report.uploads.failed ? <p className="negative">有 {report.uploads.failed} 项临时文件无法统计，已跳过。</p> : null}
      <footer>
        <p>清理保留聊天记录、登录会话和云草稿。重新查看媒体时可能需要下载。</p>
        <button className="button primary" disabled={!selected.length} onClick={() => setConfirm(true)}>
          <Trash2 size={16} />清理所选{selected.length ? ' · ' + bytes(amount) : ''}
        </button>
      </footer>
    </>}
    {confirm && <Modal title="清理所选文件" onClose={() => { if (!clearing) setConfirm(false) }}>
      <div className="form storage-prompt">
        <p>将清理「{account.name}」的{selected.map(item => item.name).join('、')}，预计释放 <strong>{bytes(amount)}</strong>。</p>
        <p className="muted">仅清理服务器本地文件。若原消息已删除或无权访问，媒体可能无法重新下载。</p>
        {checked.includes('uploads') && <p className="negative">过期上传将永久删除，相应的未完成上传需要重新开始。</p>}
        <div className="modal-actions"><button disabled={clearing} className="button secondary" onClick={() => setConfirm(false)}>取消</button>
          <button disabled={clearing} className="button danger" onClick={clear}>{clearing ? '清理中…' : '确认清理'}</button></div>
      </div>
    </Modal>}
  </section>
}
