import { useEffect, useState } from 'react'
import { BarChart3, Copy } from 'lucide-react'
import { api, errorText, post, type Message } from './api'
import { extractStatMetrics } from './ChatManageModals'
import { dateLabel, Err, Modal } from './ui'

type Info = {
  available: string[]
  viewers?: { viewers: { user_id: number; view_date: number; name?: string }[] }
  link?: { link: string; is_public: boolean }
  read?: { '@type': string; read_date?: number }
}

const READ_STATUS: Record<string, string> = {
  messageReadDateUnread: '尚未阅读',
  messageReadDateTooOld: '阅读时间已过期',
  messageReadDateUserPrivacyRestricted: '对方限制了阅读时间的可见性',
  messageReadDateMyPrivacyRestricted: '当前账号的隐私设置限制了阅读时间的可见性',
}

export function MessageInfo({ path, message, onClose }: { path: string; message: Message; onClose: () => void }) {
  const [info, setInfo] = useState<Info | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [stats, setStats] = useState<Record<string, unknown> | null>(null)
  const [loadingStats, setLoadingStats] = useState(false)
  const [statsError, setStatsError] = useState('')
  const chatId = message.chat_id
  const messageId = message.id
  useEffect(() => {
    const controller = new AbortController()
    void api<Info>(`${path}/chats/${chatId}/messages/${messageId}/info`, { signal: controller.signal }).then(setInfo)
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorText(reason)) })
    return () => controller.abort()
  }, [path, chatId, messageId])

  async function loadStats() {
    setLoadingStats(true)
    setStatsError('')
    try {
      setStats(await post<Record<string, unknown>>(`${path}/actions/message_statistics`, {
        chat_id: chatId, values: { message_id: messageId },
      }))
    } catch (failure) { setStatsError(errorText(failure)) }
    finally { setLoadingStats(false) }
  }

  const statMetrics = stats ? extractStatMetrics(stats) : []
  return <Modal title="消息信息" onClose={onClose}>
    {!info && !error ? <p className="muted">正在查询…</p> : null}
    {info && !info.available.length ? <p className="muted">Telegram 当前未提供这条消息的链接或阅读信息。</p> : null}
    {info?.link ? <label className="form-label">消息链接
      <div className="message-link-copy"><input readOnly aria-label="消息链接" value={info.link.link} onFocus={(event) => event.target.select()} />
        <button className="button secondary compact" onClick={() => {
          void navigator.clipboard.writeText(info.link!.link).then(() => setCopied(true))
            .catch(() => setError('无法写入剪贴板，请手动复制链接。'))
        }}><Copy size={15} />{copied ? '已复制' : '复制'}</button></div>
    </label> : null}
    {info?.read ? <p className="state-note">{info.read.read_date ? `阅读时间 · ${dateLabel(info.read.read_date)}`
      : READ_STATUS[info.read['@type']] ?? '阅读时间不可用'}</p> : null}
    {info?.viewers ? <div className="viewer-list"><h3>读者</h3>
      {info.viewers.viewers.length ? <ul>{info.viewers.viewers.map((viewer) => <li key={viewer.user_id}>
        <span>{viewer.name || '未知用户'}</span><time>{dateLabel(viewer.view_date)}</time></li>)}</ul> : <p className="muted">暂无读者数据</p>}
    </div> : null}
    <div style={{ marginTop: 12 }}>
      {!stats ? <button type="button" className="button secondary compact" disabled={loadingStats} onClick={() => void loadStats()}>
        <BarChart3 size={15} />{loadingStats ? '读取统计中…' : '查看消息统计'}
      </button> : statMetrics.length ? (
        <div className="stats-kpi-grid">
          {statMetrics.map((metric) => (
            <div key={metric.label} className="stats-kpi-card">
              <span className="stats-kpi-label">{metric.label}</span>
              <div className="stats-kpi-val"><strong>{metric.value}</strong></div>
            </div>
          ))}
        </div>
      ) : <p className="muted" style={{ fontSize: 12 }}>此消息暂无可用统计指标。</p>}
      <Err message={statsError} />
    </div>
    {info?.available.some((key) => !info[key as keyof Info]) ? <p className="state-note">部分详情暂时无法从 Telegram 查询。</p> : null}
    <Err message={error} />
  </Modal>
}
