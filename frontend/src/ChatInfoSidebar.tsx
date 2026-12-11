import { useEffect, useState } from 'react'
import { ArrowLeft, BarChart3, Bell, BellOff, ChevronRight, Clock3, Copy, FileText, Globe2, Image as ImageIcon, ImagePlus, Link2, LogOut, Mic, Settings2, Shield, Timer, UserPlus, Users, X } from 'lucide-react'
import { api, errorText, type Chat, type ChatInfo, type Message, type Notify } from './api'
import { contentText } from './ChatMessage'
import { ChatAvatar, dateLabel } from './ui'

type SharedKind = 'media' | 'files' | 'links' | 'voice'
const SHARED_TABS: { key: SharedKind; label: string }[] = [
  { key: 'media', label: '媒体' },
  { key: 'files', label: '文件' },
  { key: 'links', label: '链接' },
  { key: 'voice', label: '语音' },
]

function mediaThumbId(message: Message): number | null {
  const sizes = message.content.photo?.sizes
  if (sizes?.length) return sizes[0]?.photo?.id ?? sizes[sizes.length - 1]?.photo?.id ?? null
  return null
}

export function ChatInfoSidebar({
  path, chat, info, loading, muting, onClose, onToggleMute, onOpenAction, onScheduled, onJumpToMessage, onStory, onMini, notify,
}: {
  path: string; chat: Chat; info: ChatInfo | null; loading: boolean; muting: boolean
  onClose: () => void; onToggleMute: (muted: boolean) => void
  onOpenAction: (actionId?: string) => void; onScheduled: () => void
  onJumpToMessage: (message: Message) => void; onStory: () => void; onMini: () => void; notify: Notify
}) {
  const [tab, setTab] = useState<SharedKind>('media')
  const [items, setItems] = useState<Message[]>([])
  const [loadingMedia, setLoadingMedia] = useState(false)
  const [mediaError, setMediaError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoadingMedia(true)
    setMediaError('')
    void api<{ items: Message[] }>(`${path}/chats/${chat.id}/shared-media?kind=${tab}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setItems(result.items ?? []) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) { setItems([]); setMediaError(errorText(failure)) } })
      .finally(() => { if (!controller.signal.aborted) setLoadingMedia(false) })
    return () => controller.abort()
  }, [chat.id, path, tab])

  const kind = info?.kind || chat.type['@type']
  const isSecret = kind === 'chatTypeSecretChat' || kind === 'chatTypeSecret'
  const isPrivate = kind === 'chatTypePrivate' || isSecret
  const isChannel = Boolean(info?.is_channel ?? chat.type.is_channel)
  const isGroup = !isPrivate && !isChannel
  const muted = info ? info.muted : (chat.notification_settings?.mute_for ?? 0) > 0
  const headingTitle = isSecret ? '秘密聊天信息' : isPrivate ? '用户信息' : isChannel ? '频道信息' : '群组信息'
  const subtitle = info?.member_count != null
    ? `${info.member_count.toLocaleString('zh-CN')} 位${isChannel ? '订阅者' : '成员'}`
    : info?.status_text || (isSecret ? '端到端加密聊天' : isChannel ? '频道' : isPrivate ? '私聊' : '群组')

  async function copyText(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value)
      notify(`已复制${label}`)
    } catch {
      notify(`无法自动复制${label}`, 'error')
    }
  }

  return <aside className="chat-info-sidebar" aria-label={headingTitle}>
    <div className="chat-info-header">
      <button type="button" className="icon-button info-mobile-back" aria-label="返回对话" title="返回对话" onClick={onClose}><ArrowLeft size={19} /></button>
      <h3>{headingTitle}</h3>
      <button type="button" className="icon-button info-desktop-close" aria-label="关闭对话信息" title="关闭对话信息" onClick={onClose}><X size={17} /></button>
    </div>

    <div className="chat-info-scroll">
      <div className="chat-info-hero">
        <ChatAvatar path={path} name={chat.title} fileId={info?.photo_file_id ?? chat.photo?.small?.id} size="lg" />
        <div className="chat-info-hero-meta">
          <h4>{chat.title}</h4>
          <span>{loading && !info ? '正在读取资料…' : subtitle}</span>
        </div>
      </div>

      <div className="chat-info-section">
        {info?.username ? <button type="button" className="chat-info-fact" onClick={() => void copyText(`@${info.username}`, '用户名')}>
          <div><strong>@{info.username}</strong><small>用户名</small></div>
          <Copy size={14} className="chat-info-muted-icon" />
        </button> : null}
        {info?.invite_link ? <button type="button" className="chat-info-fact" onClick={() => void copyText(info.invite_link!, '邀请链接')}>
          <div><strong className="chat-info-link-text">{info.invite_link}</strong><small>邀请链接</small></div>
          <Copy size={14} className="chat-info-muted-icon" />
        </button> : null}
        {info?.description ? <div className="chat-info-bio">
          <p>{info.description}</p>
          <small>{isPrivate ? '简介' : '说明'}</small>
        </div> : null}
        <button type="button" className="chat-info-row" disabled={muting} aria-pressed={!muted}
          onClick={() => onToggleMute(!muted)}>
          <span className="chat-info-row-label">{muted ? <BellOff size={16} /> : <Bell size={16} />}消息通知</span>
          <span className={`info-switch${!muted ? ' on' : ''}`} aria-hidden="true" />
        </button>
      </div>

      <div className="chat-info-section">
        {isGroup ? <>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('chat_admins')}>
            <span className="chat-info-row-label"><Shield size={16} />群管理员</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('get_member')}>
            <span className="chat-info-row-label"><Users size={16} />查询群成员</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('create_invite')}>
            <span className="chat-info-row-label"><Link2 size={16} />生成邀请链接</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('join_requests')}>
            <span className="chat-info-row-label"><UserPlus size={16} />入群申请</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
        </> : null}

        {isChannel ? <>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('chat_admins')}>
            <span className="chat-info-row-label"><Shield size={16} />频道管理员</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('channel_statistics')}>
            <span className="chat-info-row-label"><BarChart3 size={16} />频道统计</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
          <button type="button" className="chat-info-row" onClick={() => onOpenAction('create_invite')}>
            <span className="chat-info-row-label"><Link2 size={16} />生成邀请链接</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
        </> : null}

        {!isSecret ? <>
          <button type="button" className="chat-info-row" onClick={onScheduled}>
            <span className="chat-info-row-label"><Clock3 size={16} />定时消息</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
          <button type="button" className="chat-info-row" onClick={onStory}>
            <span className="chat-info-row-label"><ImagePlus size={16} />对话故事</span><ChevronRight size={15} className="chat-info-muted-icon" />
          </button>
        </> : null}

        {isPrivate && !isSecret ? <button type="button" className="chat-info-row" onClick={onMini}>
          <span className="chat-info-row-label"><Globe2 size={16} />打开小程序</span><ChevronRight size={15} className="chat-info-muted-icon" />
        </button> : null}

        <button type="button" className="chat-info-row" onClick={() => onOpenAction('auto_delete')}>
          <span className="chat-info-row-label"><Timer size={16} />消息自动删除</span><ChevronRight size={15} className="chat-info-muted-icon" />
        </button>

        <button type="button" className="chat-info-row" onClick={() => onOpenAction(undefined)}>
          <span className="chat-info-row-label"><Settings2 size={16} />更多管理工具</span><ChevronRight size={15} className="chat-info-muted-icon" />
        </button>

        {!isPrivate ? <button type="button" className="chat-info-row danger" onClick={() => onOpenAction('leave')}>
          <span className="chat-info-row-label"><LogOut size={16} />{isChannel ? '退出频道' : '退出群组'}</span>
        </button> : null}
      </div>

      {!isSecret ? <div className="chat-info-shared">
        <div className="chat-info-tabs" role="tablist" aria-label="共享内容">
          {SHARED_TABS.map((item) => <button key={item.key} type="button" role="tab" aria-selected={tab === item.key}
            className={`chat-info-tab${tab === item.key ? ' active' : ''}`} onClick={() => setTab(item.key)}>{item.label}</button>)}
        </div>
        <div className="chat-info-shared-body">
          {loadingMedia ? <p className="chat-info-empty">正在加载…</p>
            : mediaError ? <p className="chat-info-empty">{mediaError}</p>
            : !items.length ? <p className="chat-info-empty">暂无{SHARED_TABS.find((t) => t.key === tab)?.label}</p>
            : tab === 'media' ? <div className="shared-media-grid">
              {items.map((message) => {
                const thumbId = mediaThumbId(message)
                return <button key={message.id} type="button" className="shared-media-tile" title={dateLabel(message.date)}
                  onClick={() => onJumpToMessage(message)}>
                  {thumbId ? <img src={`/api${path}/files/${thumbId}?inline=true`} alt="" loading="lazy" />
                    : <span className="shared-media-placeholder"><ImageIcon size={18} /></span>}
                </button>
              })}
            </div> : <div className="shared-item-list">
              {items.map((message) => <button key={message.id} type="button" className="shared-item-row"
                onClick={() => onJumpToMessage(message)}>
                <span className="shared-item-icon">
                  {tab === 'files' ? <FileText size={15} /> : tab === 'links' ? <Link2 size={15} /> : <Mic size={15} />}
                </span>
                <span className="shared-item-text">
                  <strong>{message.content.document?.file_name || contentText(message.content)}</strong>
                  <small>{dateLabel(message.date)}</small>
                </span>
              </button>)}
            </div>}
        </div>
      </div> : null}
    </div>
  </aside>
}
