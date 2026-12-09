import { useEffect, useState } from 'react'
import { Copy } from 'lucide-react'
import { api, errorText, type Message } from './api'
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
  const chatId = message.chat_id
  const messageId = message.id
  useEffect(() => {
    const controller = new AbortController()
    void api<Info>(`${path}/chats/${chatId}/messages/${messageId}/info`, { signal: controller.signal }).then(setInfo)
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorText(reason)) })
    return () => controller.abort()
  }, [path, chatId, messageId])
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
        <span>{viewer.name || viewer.user_id}</span><time>{dateLabel(viewer.view_date)}</time></li>)}</ul> : <p className="muted">暂无读者数据</p>}
    </div> : null}
    {info?.available.some((key) => !info[key as keyof Info]) ? <p className="state-note">部分详情暂时无法从 Telegram 查询。</p> : null}
    <Err message={error} />
  </Modal>
}
