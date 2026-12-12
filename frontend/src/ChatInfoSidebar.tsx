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
  Shield,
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
  MemberProfile,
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
  onRetry,
  onToggleMute,
  onSearch,
  onScheduled,
  onJumpToMessage,
  onStory,
  onMini,
  onOpenDirectChat,
  onChatUpdated,
  joining,
  onJoin,
  onLeftChat,
  onTopics,
  notify,
}: {
  path: string
  chat: Chat
  info: ChatInfo | null
  loading: boolean
  muting: boolean
  onClose: () => void
  onRetry: () => void
  onToggleMute: (muted: boolean) => void
  onSearch: () => void
  onScheduled: () => void
  onJumpToMessage: (message: Message) => void
  onStory: () => void
  onMini: () => void
  onOpenDirectChat: (chat: Chat) => void
  onChatUpdated: (patch: { title?: string; description?: string; autoDelete?: number; inviteLink?: string }) => void
  joining: boolean
  onJoin: () => void
  onLeftChat: () => void
  onTopics: () => void
  notify: Notify
}) {
  const kind = info?.kind || chat.type['@type']
  const isSecret = kind === 'chatTypeSecretChat' || kind === 'chatTypeSecret'
  const isPrivate = kind === 'chatTypePrivate' || isSecret
  const isChannel = Boolean(info?.is_channel ?? chat.type.is_channel)

  const [tab, setTab] = useState<InfoTab>(isPrivate ? 'media' : 'members')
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

  const [editModal, setEditModal] = useState<'details' | 'timer' | 'invite' | null>(null)
  const [profile, setProfile] = useState<ChatMember | null>(null)
  const [banning, setBanning] = useState(false)
  const [addMemberModal, setAddMemberModal] = useState(false)
  const [adminTarget, setAdminTarget] = useState<ChatMember | null>(null)
  const [joinRequestsModal, setJoinRequestsModal] = useState(false)
  const [leaveModal, setLeaveModal] = useState(false)
  const [statsModal, setStatsModal] = useState(false)

  const loadMembers = useCallback(async (signal?: AbortSignal) => {
    if (isPrivate) return
    setMemberError('')
    try {
      const params = new URLSearchParams({ filter: memberFilter })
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
  }, [chat.id, isPrivate, memberFilter, memberQuery, path])

  useEffect(() => {
    if (tab !== 'members' || isPrivate) return
    const controller = new AbortController()
    setLoadingMembers(true)
    const timer = window.setTimeout(() => void loadMembers(controller.signal), memberQuery.trim() ? 240 : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [isPrivate, loadMembers, memberQuery, memberRevision, tab])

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
    setMemberQuery('')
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

  async function confirmBan(member: ChatMember) {
    if (banning) return
    setBanning(true)
    try {
      await post(`${path}/actions/ban_member`, { chat_id: chat.id, values: { user_id: member.user_id }, confirmed: true })
      notify(`已将 ${member.name} 移出并封禁`)
      setBanConfirmId(null)
      setMemberRevision((v) => v + 1)
    } catch (failure) {
      notify(errorText(failure), 'error')
    } finally { setBanning(false) }
  }

  const tabs: { key: InfoTab; label: string }[] = [
    ...(!isPrivate ? [{ key: 'members' as const, label: isChannel ? '订阅者' : '成员' }] : []),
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
              disabled={!info} onClick={() => setEditModal('details')}>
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
              {!loading && !info ? <button type="button" className="button secondary compact" onClick={onRetry}>
                资料读取失败，点击重试
              </button> : null}
            </div>
          </div>

          <div className="chat-info-quick">
            <button type="button" onClick={onSearch}><Search size={19} />搜索</button>
            <button type="button" disabled={muting} aria-label="消息通知" aria-pressed={!muted} onClick={() => onToggleMute(!muted)}>
              {muted ? <Bell size={19} /> : <BellOff size={19} />}{muted ? '取消静音' : '静音'}
            </button>
            {!isPrivate ? <>
              <button type="button" onClick={() => jumpToMembers('all')}><Users size={19} />{isChannel ? '订阅者' : '成员'}</button>
              <button type="button" aria-label={isChannel ? '添加订阅者' : '添加群成员'} onClick={() => setAddMemberModal(true)}><UserPlus size={19} />添加</button>
            </> : !isSecret ? <>
              <button type="button" onClick={onStory}><ImagePlus size={19} />故事</button>
              <button type="button" onClick={onMini}><Globe2 size={19} />小程序</button>
            </> : null}
          </div>

          <div className="chat-info-section">
            {info?.username ? (
              <button type="button" className="chat-info-fact" onClick={() => void copyText(`@${info.username}`, '用户名')}>
                <div><strong>@{info.username}</strong><small>用户名</small></div>
                <Copy size={14} className="chat-info-muted-icon" />
              </button>
            ) : null}
            {info?.description ? (
              <div className="chat-info-bio">
                <p>{info.description}</p>
                <small>{isPrivate ? '简介' : '说明'}</small>
              </div>
            ) : null}
            <button type="button" className="chat-info-row" disabled={!info} onClick={() => setEditModal('timer')}>
              <span className="chat-info-row-label"><Timer size={17} />消息自动删除</span>
              <span className="chat-info-row-value">{info ? autoDeleteLabel(info.message_auto_delete_time) : '—'}<ChevronRight size={15} /></span>
            </button>
            {!isSecret ? <button type="button" className="chat-info-row" onClick={onScheduled}>
              <span className="chat-info-row-label"><Clock3 size={17} />定时消息</span><ChevronRight size={15} />
            </button> : null}
            {!isPrivate ? <button type="button" className="chat-info-row" onClick={onStory}>
              <span className="chat-info-row-label"><ImagePlus size={17} />对话故事</span><ChevronRight size={15} />
            </button> : null}
          </div>

          {!isPrivate ? <div className="chat-info-section">
            <button type="button" className="chat-info-row" onClick={() => jumpToMembers('admins')}>
              <span className="chat-info-row-label"><Shield size={17} />{isChannel ? '频道管理员' : '群管理员'}</span>
              <ChevronRight size={15} />
            </button>
            <button type="button" className="chat-info-row" disabled={!info} onClick={() => setEditModal('invite')}>
              <span className="chat-info-row-label"><Link2 size={17} />邀请链接</span>
              <ChevronRight size={15} />
            </button>
            <button type="button" className="chat-info-row" onClick={() => setJoinRequestsModal(true)}>
              <span className="chat-info-row-label"><Users size={17} />{isChannel ? '加入申请' : '入群申请'}</span>
              <ChevronRight size={15} />
            </button>
            {chat.view_as_topics || info?.is_forum ? <button type="button" className="chat-info-row" onClick={onTopics}>
              <span className="chat-info-row-label"><MessagesSquare size={17} />群组话题</span>
              <ChevronRight size={15} />
            </button> : null}
            {kind === 'chatTypeSupergroup' ? <button type="button" className="chat-info-row" onClick={() => setStatsModal(true)}>
              <span className="chat-info-row-label"><BarChart3 size={17} />{isChannel ? '频道统计' : '群组统计'}</span>
              <ChevronRight size={15} />
            </button> : null}
            {info?.is_member === false ? (
              <div style={{ padding: '8px 14px' }}>
                <button type="button" className="button primary" style={{ width: '100%' }} disabled={joining} onClick={onJoin}>
                  <UserPlus size={16} />{joining ? '加入中…' : isChannel ? '加入频道' : '加入群组'}
                </button>
              </div>
            ) : info ? (
              <button type="button" className="chat-info-row danger" onClick={() => setLeaveModal(true)}>
                <span className="chat-info-row-label"><LogOut size={16} />{isChannel ? '退出频道' : '退出群组'}</span>
              </button>
            ) : null}
          </div> : null}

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
                    </div>
                    <div className="info-members-pills">
                        <button type="button" className={memberFilter === 'all' ? 'active' : ''} onClick={() => setMemberFilter('all')}>全部</button>
                        <button type="button" className={memberFilter === 'admins' ? 'active' : ''} onClick={() => setMemberFilter('admins')}>管理员</button>
                    </div>
                    {loadingMembers ? <p className="chat-info-empty">正在读取成员…</p>
                      : memberError ? <p className="chat-info-empty">{memberError}</p>
                      : !members.length ? <p className="chat-info-empty">暂无匹配成员</p>
                      : (
                        <div className="info-member-list">
                          {members.map((member) => (
                            <div key={member.user_id} className="info-member-wrap">
                              <div className="info-member-row">
                                <button type="button" className="info-member-profile" aria-label={`查看 ${member.name} 的成员资料`}
                                  onClick={() => setProfile(member)}>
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
                                </button>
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
                                    <button type="button" className="button danger compact" disabled={banning} onClick={() => void confirmBan(member)}>确认封禁</button>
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
              <button type="button" onClick={() => {
                memberMenuRef.current?.hidePopover()
                if (activeMember.role === 'administrator' && !activeMember.rights) setProfile(activeMember)
                else setAdminTarget(activeMember)
              }}>
                <Shield size={14} />{activeMember.role === 'administrator' ? '编辑管理员权限' : '设为管理员'}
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

      {profile ? <MemberProfile path={path} chatId={chat.id} member={profile}
        onClose={() => setProfile(null)} onMessage={() => { setProfile(null); void openDirect(profile) }}
        onManage={(member) => { setProfile(null); setAdminTarget(member) }} /> : null}
      {editModal && info ? (
        <EditChatModal path={path} chat={chat} info={info} section={editModal} isChannel={isChannel}
          onClose={() => setEditModal(null)} onSaved={onChatUpdated} notify={notify} />
      ) : null}
      {addMemberModal ? (
        <AddMemberModal path={path} chatId={chat.id} isChannel={isChannel} onClose={() => setAddMemberModal(false)}
          onAdded={() => setMemberRevision((v) => v + 1)} notify={notify} />
      ) : null}
      {adminTarget ? (
        <AdminRightsModal path={path} chatId={chat.id} member={adminTarget} isChannel={isChannel}
          onClose={() => setAdminTarget(null)} onUpdated={() => setMemberRevision((v) => v + 1)} notify={notify} />
      ) : null}
      {joinRequestsModal ? (
        <JoinRequestsModal path={path} chatId={chat.id} isChannel={isChannel} onClose={() => setJoinRequestsModal(false)}
          onChanged={() => setMemberRevision((v) => v + 1)} notify={notify} />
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
