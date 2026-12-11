import { useEffect, useState, type FormEvent } from 'react'
import { Check, Copy, Link2, Lock, LockOpen, Pencil, Pin, PinOff, Plus, Search, Shield, Trash2, UserPlus, X } from 'lucide-react'
import { api, errorText, post, type Chat, type ChatInfo, type ChatMember, type JoinRequestItem, type Notify } from './api'
import { EntityPicker, type Choice } from './EntityPicker'
import { ChatAvatar, dateLabel, Err, Modal } from './ui'

export const ADMIN_RIGHT_OPTIONS: { key: string; label: string; defaultOn?: boolean }[] = [
  { key: 'can_change_info', label: '修改群组/频道资料', defaultOn: true },
  { key: 'can_post_messages', label: '发布频道消息' },
  { key: 'can_edit_messages', label: '编辑他人频道消息' },
  { key: 'can_delete_messages', label: '删除消息', defaultOn: true },
  { key: 'can_invite_users', label: '邀请用户与审批申请', defaultOn: true },
  { key: 'can_restrict_members', label: '封禁与限制成员', defaultOn: true },
  { key: 'can_pin_messages', label: '置顶消息', defaultOn: true },
  { key: 'can_manage_topics', label: '管理群组话题' },
  { key: 'can_promote_members', label: '任命新管理员' },
  { key: 'can_post_stories', label: '发布故事' },
  { key: 'can_edit_stories', label: '编辑故事' },
  { key: 'can_delete_stories', label: '删除故事' },
  { key: 'can_manage_direct_messages', label: '管理频道私信' },
  { key: 'can_manage_tags', label: '管理成员标签' },
  { key: 'can_send_welcome_messages', label: '发送欢迎消息' },
  { key: 'is_anonymous', label: '保持匿名管理' },
]

export const AUTO_DELETE_PRESETS: { seconds: number; label: string }[] = [
  { seconds: 0, label: '关闭' },
  { seconds: 86400, label: '1 天' },
  { seconds: 604800, label: '1 周' },
  { seconds: 2678400, label: '1 个月' },
]

export function autoDeleteLabel(seconds?: number): string {
  if (!seconds) return '关闭'
  const preset = AUTO_DELETE_PRESETS.find((item) => item.seconds === seconds)
  if (preset) return preset.label
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`
  return `${seconds} 秒`
}

export function EditChatModal({
  path, chat, info, isPrivate, isChannel, onClose, onSaved, notify,
}: {
  path: string; chat: Chat; info: ChatInfo | null; isPrivate: boolean; isChannel: boolean
  onClose: () => void; onSaved: (patch: { title?: string; description?: string; autoDelete?: number; inviteLink?: string }) => void
  notify: Notify
}) {
  const [title, setTitle] = useState(chat.title)
  const [description, setDescription] = useState(info?.description ?? '')
  const [autoDelete, setAutoDelete] = useState(info?.message_auto_delete_time ?? 0)
  const [inviteLink, setInviteLink] = useState(info?.invite_link ?? '')
  const [inviteName, setInviteName] = useState('')
  const [needApproval, setNeedApproval] = useState(false)
  const [creatingInvite, setCreatingInvite] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function save(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      const updated: { title?: string; description?: string; autoDelete?: number; inviteLink?: string } = {}
      if (!isPrivate && title.trim() && title.trim() !== chat.title) {
        await post(`${path}/actions/chat_title`, { chat_id: chat.id, values: { title: title.trim() }, confirmed: true })
        updated.title = title.trim()
      }
      if (!isPrivate && description !== (info?.description ?? '')) {
        await post(`${path}/actions/chat_description`, { chat_id: chat.id, values: { description }, confirmed: true })
        updated.description = description
      }
      if (autoDelete !== (info?.message_auto_delete_time ?? 0)) {
        await post(`${path}/actions/auto_delete`, {
          chat_id: chat.id, values: { message_auto_delete_time: autoDelete }, confirmed: true,
        })
        updated.autoDelete = autoDelete
      }
      if (inviteLink && inviteLink !== (info?.invite_link ?? '')) {
        updated.inviteLink = inviteLink
      }
      onSaved(updated)
      notify('对话设置已更新')
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSaving(false)
    }
  }

  async function createInvite() {
    setCreatingInvite(true)
    setError('')
    try {
      const result = await post<{ invite_link?: string }>(`${path}/actions/create_invite`, {
        chat_id: chat.id,
        values: { name: inviteName.trim(), creates_join_request: needApproval },
        confirmed: true,
      })
      if (result.invite_link) {
        setInviteLink(result.invite_link)
        onSaved({ inviteLink: result.invite_link })
        notify('已生成新的邀请链接')
      }
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setCreatingInvite(false)
    }
  }

  async function copyInvite() {
    if (!inviteLink) return
    try {
      await navigator.clipboard.writeText(inviteLink)
      notify('已复制邀请链接')
    } catch {
      notify('无法自动复制链接', 'error')
    }
  }

  const presetValues = AUTO_DELETE_PRESETS.map((item) => item.seconds)
  return (
    <Modal title={isPrivate ? '消息自动删除' : isChannel ? '编辑频道资料' : '编辑群组资料'} onClose={onClose}>
      <form className="form" onSubmit={save}>
        {!isPrivate ? (
          <>
            <label>
              {isChannel ? '频道名称' : '群组名称'}
              <input value={title} maxLength={128} required disabled={saving} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <label>
              简介说明
              <textarea rows={3} maxLength={255} value={description} disabled={saving}
                placeholder="输入简介或群公告…" onChange={(event) => setDescription(event.target.value)} />
            </label>
          </>
        ) : null}

        <div className="native-field-block">
          <span className="native-field-label">消息自动删除</span>
          <div className="preset-pills" role="radiogroup" aria-label="消息自动删除周期">
            {AUTO_DELETE_PRESETS.map((preset) => (
              <button key={preset.seconds} type="button" role="radio" aria-checked={autoDelete === preset.seconds}
                className={`preset-pill${autoDelete === preset.seconds ? ' active' : ''}`} disabled={saving}
                onClick={() => setAutoDelete(preset.seconds)}>
                {preset.label}
              </button>
            ))}
            {!presetValues.includes(autoDelete) ? (
              <button type="button" role="radio" aria-checked className="preset-pill active" disabled>
                {autoDeleteLabel(autoDelete)}
              </button>
            ) : null}
          </div>
        </div>

        {!isPrivate ? (
          <div className="native-field-block native-invite-box">
            <span className="native-field-label">邀请链接</span>
            {inviteLink ? (
              <div className="native-invite-current">
                <code>{inviteLink}</code>
                <button type="button" className="icon-button" aria-label="复制邀请链接" title="复制邀请链接" onClick={() => void copyInvite()}>
                  <Copy size={15} />
                </button>
              </div>
            ) : <p className="muted" style={{ fontSize: 12 }}>当前暂无公开邀请链接</p>}
            <div className="native-invite-create">
              <input value={inviteName} placeholder="新链接备注名称（可选）" disabled={creatingInvite || saving}
                onChange={(event) => setInviteName(event.target.value)} />
              <label className="check-line">
                <input type="checkbox" checked={needApproval} disabled={creatingInvite || saving}
                  onChange={(event) => setNeedApproval(event.target.checked)} />
                新成员加入需管理员批准
              </label>
              <button type="button" className="button secondary compact" disabled={creatingInvite || saving} onClick={() => void createInvite()}>
                <Link2 size={14} />{creatingInvite ? '生成中…' : '生成新邀请链接'}
              </button>
            </div>
          </div>
        ) : null}

        <Err message={error} />
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={saving}>{saving ? '保存中…' : '保存修改'}</button>
        </div>
      </form>
    </Modal>
  )
}

export function AdminRightsModal({
  path, chatId, member, isChannel, onClose, onUpdated, notify,
}: {
  path: string; chatId: number; member: ChatMember; isChannel: boolean
  onClose: () => void; onUpdated: () => void; notify: Notify
}) {
  const isAlreadyAdmin = member.role === 'administrator'
  const [rights, setRights] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {}
    for (const option of ADMIN_RIGHT_OPTIONS) {
      if (member.rights && option.key in member.rights) initial[option.key] = Boolean(member.rights[option.key])
      else if (!isAlreadyAdmin) initial[option.key] = Boolean(option.defaultOn || (isChannel && option.key === 'can_post_messages'))
      else initial[option.key] = false
    }
    return initial
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/promote`, {
        chat_id: chatId,
        values: { user_id: member.user_id, ...rights },
        confirmed: true,
      })
      notify(isAlreadyAdmin ? '已更新管理员权限' : `已将 ${member.name} 设为管理员`)
      onUpdated()
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  async function demote() {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/demote`, {
        chat_id: chatId,
        values: { user_id: member.user_id },
        confirmed: true,
      })
      notify(`已撤销 ${member.name} 的管理员权限`)
      onUpdated()
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={isAlreadyAdmin ? '编辑管理员权限' : '设为管理员'} onClose={onClose}>
      <div className="native-member-banner">
        <ChatAvatar path={path} name={member.name} fileId={member.photo_file_id} size="sm" />
        <div>
          <strong>{member.name}</strong>
          <small>{member.username ? `@${member.username}` : member.status_text || '群成员'}</small>
        </div>
        {isAlreadyAdmin ? <span className="member-role-badge admin"><Shield size={11} />管理员</span> : null}
      </div>
      <form className="form" onSubmit={save}>
        <div className="admin-rights-list">
          {ADMIN_RIGHT_OPTIONS.map((option) => (
            <label key={option.key} className="admin-right-row">
              <span>{option.label}</span>
              <input
                type="checkbox"
                checked={Boolean(rights[option.key])}
                disabled={busy}
                onChange={(event) => setRights((old) => ({ ...old, [option.key]: event.target.checked }))}
              />
            </label>
          ))}
        </div>
        <Err message={error} />
        <div className="modal-actions">
          {isAlreadyAdmin ? (
            <button type="button" className="button text-danger" style={{ marginRight: 'auto' }} disabled={busy} onClick={() => void demote()}>
              撤销管理员
            </button>
          ) : null}
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy}>{busy ? '保存中…' : '保存权限'}</button>
        </div>
      </form>
    </Modal>
  )
}

export function AddMemberModal({
  path, chatId, onClose, onAdded, notify,
}: {
  path: string; chatId: number; onClose: () => void; onAdded: () => void; notify: Notify
}) {
  const [selected, setSelected] = useState<Choice[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!selected[0]) { setError('请先选择要添加的用户'); return }
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/add_member`, {
        chat_id: chatId,
        values: { user_id: Number(selected[0].value) },
        confirmed: true,
      })
      notify(`已添加 ${selected[0].label}`)
      onAdded()
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="添加群成员" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <EntityPicker path={path} kind="people" label="选择联系人或用户" value={selected} onChange={setSelected} initialOpen disabled={busy} />
        <Err message={error} />
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy || !selected.length}>
            <UserPlus size={15} />{busy ? '添加中…' : '添加到群组'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function JoinRequestsModal({
  path, chatId, onClose, onChanged, notify,
}: {
  path: string; chatId: number; onClose: () => void; onChanged: () => void; notify: Notify
}) {
  const [items, setItems] = useState<JoinRequestItem[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    const params = new URLSearchParams()
    if (query.trim()) params.set('query', query.trim())
    void api<{ items: JoinRequestItem[] }>(`${path}/chats/${chatId}/join-requests?${params}`, { signal: controller.signal })
      .then((res) => { if (!controller.signal.aborted) setItems(res.items ?? []) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [chatId, path, query])

  async function review(item: JoinRequestItem, approve: boolean) {
    setBusyId(item.user_id)
    setError('')
    try {
      await post(`${path}/actions/review_request`, {
        chat_id: chatId,
        values: { user_id: item.user_id, approve },
        confirmed: true,
      })
      setItems((old) => old.filter((candidate) => candidate.user_id !== item.user_id))
      onChanged()
      notify(approve ? `已批准 ${item.name} 加入` : `已拒绝 ${item.name} 的申请`)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Modal title="入群申请" onClose={onClose}>
      <div className="form">
        <div className="search-field">
          <Search size={15} />
          <input aria-label="按名称筛选申请人" placeholder="按名称筛选申请人" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <Err message={error} />
        {loading ? <p className="muted">正在读取申请列表…</p>
          : !items.length ? <p className="muted">暂无待处理的入群申请。</p>
          : (
            <div className="native-card-list">
              {items.map((item) => (
                <div key={item.user_id} className="native-request-row">
                  <ChatAvatar path={path} name={item.name} fileId={item.photo_file_id} size="sm" />
                  <div className="native-request-meta">
                    <strong>{item.name}</strong>
                    <small>{[item.username ? `@${item.username}` : '', item.bio, item.date ? dateLabel(item.date) : ''].filter(Boolean).join(' · ')}</small>
                  </div>
                  <div className="native-request-actions">
                    <button type="button" className="button primary compact" disabled={busyId === item.user_id}
                      onClick={() => void review(item, true)}>
                      <Check size={14} />批准
                    </button>
                    <button type="button" className="button secondary compact" disabled={busyId === item.user_id}
                      onClick={() => void review(item, false)}>
                      <X size={14} />拒绝
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
      </div>
    </Modal>
  )
}

type TopicItem = { info: { forum_topic_id: number; name: string; is_closed?: boolean; is_pinned?: boolean } }

export function ForumTopicsModal({
  path, chatId, onClose, onSelectTopic, notify,
}: {
  path: string; chatId: number; onClose: () => void; onSelectTopic: (topicId: number | null) => void; notify: Notify
}) {
  const [topics, setTopics] = useState<TopicItem[]>([])
  const [loading, setLoading] = useState(true)
  const [newName, setNewName] = useState('')
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameText, setRenameText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function refresh() {
    setLoading(true)
    setError('')
    try {
      const res = await post<{ topics?: TopicItem[] }>(`${path}/actions/forums`, { chat_id: chatId, values: { query: '' } })
      setTopics(res.topics ?? [])
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void refresh() }, [chatId, path])

  async function createTopic(event: FormEvent) {
    event.preventDefault()
    if (!newName.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/create_topic`, { chat_id: chatId, values: { name: newName.trim() } })
      setNewName('')
      notify('话题已创建')
      await refresh()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function saveRename(topicId: number) {
    if (!renameText.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/rename_topic`, { chat_id: chatId, values: { forum_topic_id: topicId, name: renameText.trim() } })
      setRenamingId(null)
      notify('话题名称已更新')
      await refresh()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function togglePin(item: TopicItem) {
    setBusy(true)
    try {
      await post(`${path}/actions/pin_topic`, {
        chat_id: chatId, values: { forum_topic_id: item.info.forum_topic_id, is_pinned: !item.info.is_pinned },
      })
      await refresh()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function toggleClose(item: TopicItem) {
    setBusy(true)
    try {
      await post(`${path}/actions/close_topic`, {
        chat_id: chatId, values: { forum_topic_id: item.info.forum_topic_id, is_closed: !item.info.is_closed }, confirmed: true,
      })
      await refresh()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function removeTopic(item: TopicItem) {
    setBusy(true)
    try {
      await post(`${path}/actions/delete_topic`, {
        chat_id: chatId, values: { forum_topic_id: item.info.forum_topic_id }, confirmed: true,
      })
      notify(`已删除话题「${item.info.name}」`)
      await refresh()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return (
    <Modal title="管理群组话题" onClose={onClose}>
      <div className="form">
        <form className="native-inline-create" onSubmit={createTopic}>
          <input value={newName} placeholder="输入新话题名称…" disabled={busy} onChange={(event) => setNewName(event.target.value)} />
          <button type="submit" className="button primary compact" disabled={busy || !newName.trim()}>
            <Plus size={15} />新建话题
          </button>
        </form>
        <Err message={error} />
        {loading ? <p className="muted">正在加载话题…</p>
          : !topics.length ? <p className="muted">暂无话题。</p>
          : (
            <div className="native-card-list">
              {topics.map((item) => {
                const tid = item.info.forum_topic_id
                const editingThis = renamingId === tid
                return (
                  <div key={tid} className="native-topic-row">
                    {editingThis ? (
                      <div className="native-inline-create" style={{ flex: 1 }}>
                        <input value={renameText} autoFocus disabled={busy} onChange={(event) => setRenameText(event.target.value)} />
                        <button type="button" className="button primary compact" disabled={busy} onClick={() => void saveRename(tid)}>保存</button>
                        <button type="button" className="button secondary compact" disabled={busy} onClick={() => setRenamingId(null)}>取消</button>
                      </div>
                    ) : (
                      <>
                        <button type="button" className="native-topic-link" onClick={() => { onSelectTopic(tid); onClose() }}>
                          <strong>{item.info.name}</strong>
                          <span className="native-topic-badges">
                            {item.info.is_pinned ? <em className="member-role-badge">置顶</em> : null}
                            {item.info.is_closed ? <em className="member-role-badge">已关闭</em> : null}
                          </span>
                        </button>
                        <div className="native-topic-actions">
                          <button type="button" className="icon-button" title="重命名" aria-label="重命名话题" disabled={busy}
                            onClick={() => { setRenamingId(tid); setRenameText(item.info.name) }}><Pencil size={14} /></button>
                          <button type="button" className="icon-button" title={item.info.is_pinned ? '取消置顶' : '置顶话题'} aria-label="切换置顶" disabled={busy}
                            onClick={() => void togglePin(item)}>{item.info.is_pinned ? <PinOff size={14} /> : <Pin size={14} />}</button>
                          <button type="button" className="icon-button" title={item.info.is_closed ? '重新打开' : '关闭话题'} aria-label="切换关闭" disabled={busy}
                            onClick={() => void toggleClose(item)}>{item.info.is_closed ? <LockOpen size={14} /> : <Lock size={14} />}</button>
                          <button type="button" className="icon-button text-danger" title="删除话题" aria-label="删除话题" disabled={busy}
                            onClick={() => void removeTopic(item)}><Trash2 size={14} /></button>
                        </div>
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
      </div>
    </Modal>
  )
}

export function LeaveChatModal({
  path, chat, isChannel, onClose, onLeft, notify,
}: {
  path: string; chat: Chat; isChannel: boolean; onClose: () => void; onLeft: () => void; notify: Notify
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function confirm() {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/leave`, { chat_id: chat.id, values: {}, confirmed: true })
      notify(isChannel ? `已退出频道「${chat.title}」` : `已退出群组「${chat.title}」`)
      onLeft()
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={isChannel ? '退出频道' : '退出群组'} onClose={onClose}>
      <p style={{ fontSize: 13.5, lineHeight: 1.6, marginBottom: 12 }}>
        确定退出「<strong>{chat.title}</strong>」吗？退出后将不再接收该{isChannel ? '频道' : '群组'}的新消息。
      </p>
      <Err message={error} />
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void confirm()}>
          {busy ? '处理中…' : isChannel ? '确认退出频道' : '确认退出群组'}
        </button>
      </div>
    </Modal>
  )
}

type StatMetric = { label: string; value: string; delta?: string; positive?: boolean }

const STAT_FIELD_LABELS: Record<string, string> = {
  member_count: '订阅者 / 成员数',
  message_count: '消息总数',
  viewer_count: '活跃观看者',
  sender_count: '活跃发言者',
  mean_message_view_count: '平均每条阅读量',
  mean_message_share_count: '平均每条转发量',
  mean_message_reaction_count: '平均每条互动量',
  mean_story_view_count: '故事平均观看量',
  mean_story_share_count: '故事平均转发量',
  mean_story_reaction_count: '故事平均互动量',
  enabled_notifications_percentage: '开启通知比例',
  view_count: '观看次数',
  forward_count: '转发次数',
  share_count: '分享次数',
  reaction_count: '表情回应数',
}

export function extractStatMetrics(raw: Record<string, unknown>): StatMetric[] {
  const metrics: StatMetric[] = []
  for (const [key, label] of Object.entries(STAT_FIELD_LABELS)) {
    const val = raw[key]
    if (val === null || val === undefined) continue
    if (typeof val === 'number') {
      const formatted = key.endsWith('_percentage') ? `${val.toFixed(1)}%` : val.toLocaleString('zh-CN')
      metrics.push({ label, value: formatted })
    } else if (typeof val === 'object' && val !== null && 'value' in val) {
      const obj = val as { value?: number; previous_value?: number; growth_rate_percentage?: number }
      if (typeof obj.value === 'number') {
        let delta: string | undefined
        let positive: boolean | undefined
        if (typeof obj.growth_rate_percentage === 'number' && Number.isFinite(obj.growth_rate_percentage)) {
          const sign = obj.growth_rate_percentage > 0 ? '+' : ''
          delta = `${sign}${obj.growth_rate_percentage.toFixed(1)}%`
          positive = obj.growth_rate_percentage >= 0
        } else if (typeof obj.previous_value === 'number') {
          const diff = obj.value - obj.previous_value
          delta = `${diff >= 0 ? '+' : ''}${diff.toLocaleString('zh-CN')}`
          positive = diff >= 0
        }
        metrics.push({ label, value: obj.value.toLocaleString('zh-CN'), delta, positive })
      }
    }
  }
  return metrics
}

export function StatsModal({
  path, chatId, title, kind, targetId, onClose,
}: {
  path: string
  chatId: number
  title: string
  kind: 'channel' | 'message' | 'story'
  targetId?: number
  onClose: () => void
}) {
  const [data, setData] = useState<Record<string, unknown> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    const actionId = kind === 'channel' ? 'channel_statistics' : kind === 'message' ? 'message_statistics' : 'story_statistics'
    const values = kind === 'message' ? { message_id: targetId } : kind === 'story' ? { story_id: targetId } : {}
    void api<Record<string, unknown>>(`${path}/actions/${actionId}`, {
      method: 'POST',
      body: JSON.stringify({ chat_id: chatId, values }),
      signal: controller.signal,
    }).then((res) => { if (!controller.signal.aborted) setData(res) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [chatId, kind, path, targetId])

  const metrics = data ? extractStatMetrics(data) : []
  const period = data?.period as { start_date?: number; end_date?: number } | undefined
  const heading = kind === 'channel' ? '频道与群组统计' : kind === 'message' ? '消息统计' : '故事统计'

  return (
    <Modal title={heading} description={title} onClose={onClose} wide>
      {loading ? <p className="muted">正在读取统计数据…</p>
        : error ? <Err message={error} />
        : (
          <div className="form">
            {period?.start_date && period?.end_date ? (
              <p className="muted" style={{ fontSize: 12 }}>统计周期：{dateLabel(period.start_date)} — {dateLabel(period.end_date)}</p>
            ) : null}
            {metrics.length ? (
              <div className="stats-kpi-grid">
                {metrics.map((metric) => (
                  <div key={metric.label} className="stats-kpi-card">
                    <span className="stats-kpi-label">{metric.label}</span>
                    <div className="stats-kpi-val">
                      <strong>{metric.value}</strong>
                      {metric.delta ? <em className={`stats-delta${metric.positive ? ' up' : ' down'}`}>{metric.delta}</em> : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : <p className="muted">Telegram 未返回可展示的数值指标（通常需要大型频道/超级群组或管理员权限）。</p>}
          </div>
        )}
    </Modal>
  )
}
