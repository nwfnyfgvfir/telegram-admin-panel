import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Ban,
  BarChart3,
  Bell,
  BellOff,
  ChevronRight,
  Clock3,
  Copy,
  Ellipsis,
  FileText,
  Globe2,
  Image as ImageIcon,
  ImagePlus,
  Link2,
  LogOut,
  MessageSquare,
  MessagesSquare,
  Mic,
  Pencil,
  Search,
  Settings2,
  Shield,
  ShieldOff,
  Timer,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import { api, errorText, post, type Chat, type ChatInfo, type ChatMember, type Message, type Notify } from './api'
import { contentText } from './ChatMessage'
import {
  AddMemberModal,
  AdminRightsModal,
  autoDeleteLabel,
  EditChatModal,
  ForumTopicsModal,
  JoinRequestsModal,
  LeaveChatModal,
  StatsModal,
} from './ChatManageModals'
import { ChatAvatar, dateLabel, openContextMenu } from './ui'

type InfoTab = 'members' | 'media' | 'files' | 'links' | 'voice'
const MEDIA_TABS: { key: Exclude<InfoTab, 'members'>; label: string }[] = [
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
  path,
  chat,
  info,
  loading,
  muting,
  onClose,
  onToggleMute,
  onOpenAction,
  onScheduled,
  onJumpToMessage,
  onStory,
  onMini,
  onOpenDirectChat,
  onChatUpdated,
  onJoinedChat,
  onLeftChat,
  onSelectTopic,
  notify,
}: {
  path: string
  chat: Chat
  info: ChatInfo | null
  loading: boolean
  muting: boolean
  onClose: () => void
  onToggleMute: (muted: boolean) => void
  onOpenAction: (actionId?: string) => void
  onScheduled: () => void
  onJumpToMessage: (message: Message) => void
  onStory: () => void
  onMini: () => void
  onOpenDirectChat: (chat: Chat) => void
  onChatUpdated: (patch: { title?: string; description?: string; autoDelete?: number; inviteLink?: string }) => void
  onJoinedChat: () => void
  onLeftChat: () => void
  onSelectTopic: (topicId: number | null) => void
  notify: Notify
}) {
  const kind = info?.kind || chat.type['@type']
  const isSecret = kind === 'chatTypeSecretChat' || kind === 'chatTypeSecret'
  const isPrivate = kind === 'chatTypePrivate' || isSecret
  const isChannel = Boolean(info?.is_channel ?? chat.type.is_channel)
  const isGroup = !isPrivate && !isChannel

  const [tab, setTab] = useState<InfoTab>(isGroup ? 'members' : 'media')
  const [memberFilter, setMemberFilter] = useState<'all' | 'admins'>(isChannel ? 'admins' : 'all')
  const [memberQuery, setMemberQuery] = useState('')
  const [members, setMembers] = useState<ChatMember[]>([])
  const [loadingMembers, setLoadingMembers] = useState(false)
  const [memberError, setMemberError] = useState('')
  const [memberRevision, setMemberRevision] = useState(0)
  const [banConfirmId, setBanConfirmId] = useState<number | null>(null)
  const [activeMember, setActiveMember] = useState<ChatMember | null>(null)
  const memberMenuRef = useRef<HTMLDivElement>(null)
  const tabsSectionRef = useRef<HTMLDivElement>(null)

  const [items, setItems] = useState<Message[]>([])
  const [loadingMedia, setLoadingMedia] = useState(false)
  const [mediaError, setMediaError] = useState('')

  const [editModal, setEditModal] = useState(false)
  const [addMemberModal, setAddMemberModal] = useState(false)
  const [adminTarget, setAdminTarget] = useState<ChatMember | null>(null)
  const [joinRequestsModal, setJoinRequestsModal] = useState(false)
  const [topicsModal, setTopicsModal] = useState(false)
  const [leaveModal, setLeaveModal] = useState(false)
  const [statsModal, setStatsModal] = useState(false)
  const [joining, setJoining] = useState(false)

  useEffect(() => {
    setTab(isGroup ? 'members' : 'media')
    setMemberFilter(isChannel ? 'admins' : 'all')
    setMemberQuery('')
    setBanConfirmId(null)
  }, [chat.id, isChannel, isGroup])

  const loadMembers = useCallback(async (signal?: AbortSignal) => {
    if (isPrivate) return
    setLoadingMembers(true)
    setMemberError('')
    try {
      const params = new URLSearchParams({ filter: isChannel ? 'admins' : memberFilter })
      if (memberQuery.trim()) params.set('query', memberQuery.trim())
      const result = await api<{ items: ChatMember[] }>(`${path}/chats/${chat.id}/members?${params}`, { signal })
      if (!signal?.aborted) setMembers(result.items ?? [])
    } catch (failure) {
      if (!signal?.aborted) {
        setMembers([])
        setMemberError(errorText(failure))
      }
    } finally {
      if (!signal?.aborted) setLoadingMembers(false)
    }
  }, [chat.id, isChannel, isPrivate, memberFilter, memberQuery, path])

  useEffect(() => {
    if (tab !== 'members' || isPrivate) return
    const controller = new AbortController()
    void loadMembers(controller.signal)
    return () => controller.abort()
  }, [isPrivate, loadMembers, memberRevision, tab])

  useEffect(() => {
    if (tab === 'members' || isSecret) return
    const controller = new AbortController()
    setLoadingMedia(true)
    setMediaError('')
    void api<{ items: Message[] }>(`${path}/chats/${chat.id}/shared-media?kind=${tab}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setItems(result.items ?? []) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) { setItems([]); setMediaError(errorText(failure)) } })
      .finally(() => { if (!controller.signal.aborted) setLoadingMedia(false) })
    return () => controller.abort()
  }, [chat.id, isSecret, path, tab])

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

  function jumpToMembers(filter: 'all' | 'admins') {
    setTab('members')
    setMemberFilter(filter)
    requestAnimationFrame(() => tabsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }

  async function openDirect(member: ChatMember) {
    try {
      const direct = await post<Chat>(`${path}/actions/new_direct`, { values: { user_id: member.user_id } })
      onOpenDirectChat(direct)
    } catch (failure) {
      notify(errorText(failure), 'error')
    }
  }

  async function quickDemote(member: ChatMember) {
    try {
      await post(`${path}/actions/demote`, { chat_id: chat.id, values: { user_id: member.user_id }, confirmed: true })
      notify(`已撤销 ${member.name} 的管理员权限`)
      setMemberRevision((v) => v + 1)
    } catch (failure) {
      notify(errorText(failure), 'error')
    }
  }

  async function confirmBan(member: ChatMember) {
    try {
      await post(`${path}/actions/ban_member`, { chat_id: chat.id, values: { user_id: member.user_id }, confirmed: true })
      notify(`已将 ${member.name} 移出并封禁`)
      setBanConfirmId(null)
      setMemberRevision((v) => v + 1)
    } catch (failure) {
      notify(errorText(failure), 'error')
    }
  }

  async function joinThisChat() {
    setJoining(true)
    try {
      await post(`${path}/actions/join`, { chat_id: chat.id, values: {} })
      notify(isChannel ? `已加入频道「${chat.title}」` : `已加入群组「${chat.title}」`)
      onJoinedChat()
    } catch (failure) { notify(errorText(failure), 'error') }
    finally { setJoining(false) }
  }

  const tabs: { key: InfoTab; label: string }[] = [
    ...(!isPrivate ? [{ key: 'members' as const, label: isChannel ? '管理员' : '成员' }] : []),
    ...MEDIA_TABS,
  ]

  return (
    <>
      <aside className="chat-info-sidebar" aria-label={headingTitle}>
        <div className="chat-info-header">
          <button type="button" className="icon-button info-mobile-back" aria-label="返回对话" title="返回对话" onClick={onClose}>
            <ArrowLeft size={19} />
          </button>
          <h3>{headingTitle}</h3>
          {!isPrivate ? (
            <button type="button" className="icon-button" aria-label={isChannel ? '编辑频道资料' : '编辑群组资料'} title={isChannel ? '编辑频道资料' : '编辑群组资料'}
              onClick={() => setEditModal(true)}>
              <Pencil size={16} />
            </button>
          ) : null}
          <button type="button" className="icon-button info-desktop-close" aria-label="关闭对话信息" title="关闭对话信息" onClick={onClose}>
            <X size={17} />
          </button>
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
            {info?.username ? (
              <button type="button" className="chat-info-fact" onClick={() => void copyText(`@${info.username}`, '用户名')}>
                <div><strong>@{info.username}</strong><small>用户名</small></div>
                <Copy size={14} className="chat-info-muted-icon" />
              </button>
            ) : null}
            {info?.invite_link ? (
              <button type="button" className="chat-info-fact" onClick={() => void copyText(info.invite_link!, '邀请链接')}>
                <div><strong className="chat-info-link-text">{info.invite_link}</strong><small>邀请链接</small></div>
                <Copy size={14} className="chat-info-muted-icon" />
              </button>
            ) : null}
            {info?.description ? (
              <div className="chat-info-bio">
                <p>{info.description}</p>
                <small>{isPrivate ? '简介' : '说明'}</small>
              </div>
            ) : null}
            <button type="button" className="chat-info-row" disabled={muting} aria-pressed={!muted} onClick={() => onToggleMute(!muted)}>
              <span className="chat-info-row-label">{muted ? <BellOff size={16} /> : <Bell size={16} />}消息通知</span>
              <span className={`info-switch${!muted ? ' on' : ''}`} aria-hidden="true" />
            </button>
          </div>

          <div className="chat-info-section">
            {isGroup ? (
              <>
                <button type="button" className="chat-info-row" onClick={() => jumpToMembers('admins')}>
                  <span className="chat-info-row-label"><Shield size={16} />群管理员</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                <button type="button" className="chat-info-row" onClick={() => setAddMemberModal(true)}>
                  <span className="chat-info-row-label"><UserPlus size={16} />添加群成员</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                <button type="button" className="chat-info-row" onClick={() => setJoinRequestsModal(true)}>
                  <span className="chat-info-row-label"><Users size={16} />入群申请</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                <button type="button" className="chat-info-row" onClick={() => setEditModal(true)}>
                  <span className="chat-info-row-label"><Link2 size={16} />编辑资料与邀请链接</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                {kind === 'chatTypeSupergroup' ? (
                  <button type="button" className="chat-info-row" onClick={() => setStatsModal(true)}>
                    <span className="chat-info-row-label"><BarChart3 size={16} />群组统计</span>
                    <ChevronRight size={15} className="chat-info-muted-icon" />
                  </button>
                ) : null}
              </>
            ) : null}

            {isChannel ? (
              <>
                <button type="button" className="chat-info-row" onClick={() => jumpToMembers('admins')}>
                  <span className="chat-info-row-label"><Shield size={16} />频道管理员</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                <button type="button" className="chat-info-row" onClick={() => setEditModal(true)}>
                  <span className="chat-info-row-label"><Link2 size={16} />编辑频道与邀请链接</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                <button type="button" className="chat-info-row" onClick={() => setStatsModal(true)}>
                  <span className="chat-info-row-label"><BarChart3 size={16} />频道统计</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
              </>
            ) : null}

            {chat.view_as_topics ? (
              <button type="button" className="chat-info-row" onClick={() => setTopicsModal(true)}>
                <span className="chat-info-row-label"><MessagesSquare size={16} />管理群组话题</span>
                <ChevronRight size={15} className="chat-info-muted-icon" />
              </button>
            ) : null}

            {!isSecret ? (
              <>
                <button type="button" className="chat-info-row" onClick={onScheduled}>
                  <span className="chat-info-row-label"><Clock3 size={16} />定时消息</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
                <button type="button" className="chat-info-row" onClick={onStory}>
                  <span className="chat-info-row-label"><ImagePlus size={16} />对话故事</span>
                  <ChevronRight size={15} className="chat-info-muted-icon" />
                </button>
              </>
            ) : null}

            {isPrivate && !isSecret ? (
              <button type="button" className="chat-info-row" onClick={onMini}>
                <span className="chat-info-row-label"><Globe2 size={16} />打开小程序</span>
                <ChevronRight size={15} className="chat-info-muted-icon" />
              </button>
            ) : null}

            <button type="button" className="chat-info-row" onClick={() => setEditModal(true)}>
              <span className="chat-info-row-label"><Timer size={16} />消息自动删除</span>
              <span className="chat-info-row-value">
                {autoDeleteLabel(info?.message_auto_delete_time)}
                <ChevronRight size={15} className="chat-info-muted-icon" />
              </span>
            </button>

            <button type="button" className="chat-info-row" onClick={() => onOpenAction(undefined)}>
              <span className="chat-info-row-label"><Settings2 size={16} />全部管理工具（高级）</span>
              <ChevronRight size={15} className="chat-info-muted-icon" />
            </button>

            {!isPrivate && info?.is_member === false ? (
              <div style={{ padding: '8px 14px' }}>
                <button type="button" className="button primary" style={{ width: '100%' }} disabled={joining} onClick={() => void joinThisChat()}>
                  <UserPlus size={16} />{joining ? '加入中…' : isChannel ? '加入频道' : '加入群组'}
                </button>
              </div>
            ) : !isPrivate ? (
              <button type="button" className="chat-info-row danger" onClick={() => setLeaveModal(true)}>
                <span className="chat-info-row-label"><LogOut size={16} />{isChannel ? '退出频道' : '退出群组'}</span>
              </button>
            ) : null}
          </div>

          {!isSecret ? (
            <div className="chat-info-shared" ref={tabsSectionRef}>
              <div className="chat-info-tabs" role="tablist" aria-label="成员与共享内容">
                {tabs.map((item) => (
                  <button key={item.key} type="button" role="tab" aria-selected={tab === item.key}
                    className={`chat-info-tab${tab === item.key ? ' active' : ''}`} onClick={() => setTab(item.key)}>
                    {item.label}
                  </button>
                ))}
              </div>
              <div className="chat-info-shared-body">
                {tab === 'members' && !isPrivate ? (
                  <div className="info-members-panel">
                    <div className="info-members-toolbar">
                      <label className="search-field info-members-search">
                        <Search size={14} />
                        <input placeholder="搜索成员" value={memberQuery} onChange={(event) => setMemberQuery(event.target.value)} />
                      </label>
                      {isGroup ? (
                        <button type="button" className="icon-button" title="添加成员" aria-label="添加成员" onClick={() => setAddMemberModal(true)}>
                          <UserPlus size={16} />
                        </button>
                      ) : null}
                    </div>
                    {isGroup ? (
                      <div className="info-members-pills">
                        <button type="button" className={memberFilter === 'all' ? 'active' : ''} onClick={() => setMemberFilter('all')}>全部</button>
                        <button type="button" className={memberFilter === 'admins' ? 'active' : ''} onClick={() => setMemberFilter('admins')}>管理员</button>
                      </div>
                    ) : null}
                    {loadingMembers ? <p className="chat-info-empty">正在读取成员…</p>
                      : memberError ? <p className="chat-info-empty">{memberError}</p>
                      : !members.length ? <p className="chat-info-empty">暂无匹配成员</p>
                      : (
                        <div className="info-member-list">
                          {members.map((member) => (
                            <div key={member.user_id} className="info-member-wrap">
                              <div className="info-member-row">
                                <ChatAvatar path={path} name={member.name} fileId={member.photo_file_id} size="sm" />
                                <div className="info-member-meta">
                                  <div className="info-member-title">
                                    <strong>{member.name}</strong>
                                    {member.role === 'creator' ? <span className="member-role-badge creator">群主</span>
                                      : member.role === 'administrator' ? <span className="member-role-badge admin">{member.custom_title || '管理员'}</span>
                                      : null}
                                  </div>
                                  <small>{member.username ? `@${member.username}` : member.status_text || '成员'}</small>
                                </div>
                                <button type="button" className="icon-button info-member-more" aria-label={`${member.name} 的成员操作`}
                                  onClick={(event) => {
                                    const rect = event.currentTarget.getBoundingClientRect()
                                    setActiveMember(member)
                                    requestAnimationFrame(() => {
                                      openContextMenu(memberMenuRef.current, rect.right - 165, rect.bottom + 4)
                                    })
                                  }}>
                                  <Ellipsis size={16} />
                                </button>
                              </div>
                              {banConfirmId === member.user_id ? (
                                <div className="info-member-confirm">
                                  <span>移出并封禁 {member.name}？</span>
                                  <div>
                                    <button type="button" className="button danger compact" onClick={() => void confirmBan(member)}>确认封禁</button>
                                    <button type="button" className="button secondary compact" onClick={() => setBanConfirmId(null)}>取消</button>
                                  </div>
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      )}
                  </div>
                ) : loadingMedia ? <p className="chat-info-empty">正在加载…</p>
                  : mediaError ? <p className="chat-info-empty">{mediaError}</p>
                  : !items.length ? <p className="chat-info-empty">暂无{MEDIA_TABS.find((t) => t.key === tab)?.label}</p>
                  : tab === 'media' ? (
                    <div className="shared-media-grid">
                      {items.map((message) => {
                        const thumbId = mediaThumbId(message)
                        return (
                          <button key={message.id} type="button" className="shared-media-tile" title={dateLabel(message.date)}
                            onClick={() => onJumpToMessage(message)}>
                            {thumbId ? <img src={`/api${path}/files/${thumbId}?inline=true`} alt="" loading="lazy" />
                              : <span className="shared-media-placeholder"><ImageIcon size={18} /></span>}
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <div className="shared-item-list">
                      {items.map((message) => (
                        <button key={message.id} type="button" className="shared-item-row" onClick={() => onJumpToMessage(message)}>
                          <span className="shared-item-icon">
                            {tab === 'files' ? <FileText size={15} /> : tab === 'links' ? <Link2 size={15} /> : <Mic size={15} />}
                          </span>
                          <span className="shared-item-text">
                            <strong>{message.content.document?.file_name || contentText(message.content)}</strong>
                            <small>{dateLabel(message.date)}</small>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
              </div>
            </div>
          ) : null}
        </div>
      </aside>

      <div ref={memberMenuRef} popover="auto" className="action-popover" aria-label="成员操作">
        {activeMember ? (
          <>
            <button type="button" onClick={() => { memberMenuRef.current?.hidePopover(); void openDirect(activeMember) }}>
              <MessageSquare size={14} />发起私聊
            </button>
            {activeMember.role !== 'creator' ? (
              <button type="button" onClick={() => { memberMenuRef.current?.hidePopover(); setAdminTarget(activeMember) }}>
                <Shield size={14} />{activeMember.role === 'administrator' ? '编辑管理员权限' : '设为管理员'}
              </button>
            ) : null}
            {activeMember.role === 'administrator' ? (
              <button type="button" onClick={() => { memberMenuRef.current?.hidePopover(); void quickDemote(activeMember) }}>
                <ShieldOff size={14} />撤销管理员
              </button>
            ) : null}
            {activeMember.role !== 'creator' ? (
              <button type="button" className="text-danger" onClick={() => { memberMenuRef.current?.hidePopover(); setBanConfirmId(activeMember.user_id) }}>
                <Ban size={14} />移出并封禁
              </button>
            ) : null}
          </>
        ) : null}
      </div>

      {editModal ? (
        <EditChatModal path={path} chat={chat} info={info} isPrivate={isPrivate} isChannel={isChannel}
          onClose={() => setEditModal(false)} onSaved={onChatUpdated} notify={notify} />
      ) : null}
      {addMemberModal ? (
        <AddMemberModal path={path} chatId={chat.id} onClose={() => setAddMemberModal(false)}
          onAdded={() => setMemberRevision((v) => v + 1)} notify={notify} />
      ) : null}
      {adminTarget ? (
        <AdminRightsModal path={path} chatId={chat.id} member={adminTarget} isChannel={isChannel}
          onClose={() => setAdminTarget(null)} onUpdated={() => setMemberRevision((v) => v + 1)} notify={notify} />
      ) : null}
      {joinRequestsModal ? (
        <JoinRequestsModal path={path} chatId={chat.id} onClose={() => setJoinRequestsModal(false)}
          onChanged={() => setMemberRevision((v) => v + 1)} notify={notify} />
      ) : null}
      {topicsModal ? (
        <ForumTopicsModal path={path} chatId={chat.id} onClose={() => setTopicsModal(false)}
          onSelectTopic={onSelectTopic} notify={notify} />
      ) : null}
      {leaveModal ? (
        <LeaveChatModal path={path} chat={chat} isChannel={isChannel} onClose={() => setLeaveModal(false)}
          onLeft={onLeftChat} notify={notify} />
      ) : null}
      {statsModal ? (
        <StatsModal path={path} chatId={chat.id} title={chat.title} kind="channel" onClose={() => setStatsModal(false)} />
      ) : null}
    </>
  )
}
