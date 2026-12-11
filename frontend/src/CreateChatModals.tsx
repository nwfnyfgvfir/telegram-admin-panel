import { useEffect, useState, type FormEvent } from 'react'
import { Check, Compass, Link2, Lock, Megaphone, MessageSquarePlus, Search, Users } from 'lucide-react'
import { api, errorText, post, type Chat, type Notify } from './api'
import { EntityPicker, type Choice } from './EntityPicker'
import { ChatAvatar, Err, Modal } from './ui'

type ContactRow = {
  user_id: number
  name: string
  username: string | null
  photo_file_id: number | null
  status_text: string
  is_bot: boolean
}

export function NewGroupModal({
  path, onClose, onCreated, notify,
}: {
  path: string; onClose: () => void; onCreated: (chat: Chat) => void; notify: Notify
}) {
  const [title, setTitle] = useState('')
  const [query, setQuery] = useState('')
  const [contacts, setContacts] = useState<ContactRow[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set())
  const [extraUsers, setExtraUsers] = useState<Choice[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    const params = new URLSearchParams()
    if (query.trim()) params.set('query', query.trim())
    void api<{ items: ContactRow[] }>(`${path}/contacts?${params}`, { signal: controller.signal })
      .then((res) => { if (!controller.signal.aborted) setContacts((res.items ?? []).filter((item) => !item.is_bot)) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path, query])

  function toggleMember(uid: number) {
    setSelectedIds((old) => {
      const next = new Set(old)
      if (next.has(uid)) next.delete(uid)
      else next.add(uid)
      return next
    })
  }

  const allSelectedIds = Array.from(new Set([...selectedIds, ...extraUsers.map((item) => Number(item.value)).filter(Boolean)]))

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!title.trim()) { setError('请填写群组名称'); return }
    if (!allSelectedIds.length) { setError('请至少选择 1 位初始成员'); return }
    setBusy(true)
    setError('')
    try {
      const res = await post<Record<string, unknown>>(`${path}/actions/new_group`, {
        values: { title: title.trim(), user_ids: allSelectedIds.join(',') },
      })
      const created = res['@type'] === 'chat'
        ? (res as unknown as Chat)
        : res.chat_id ? await api<Chat>(`${path}/chats/${res.chat_id}`) : null
      if (created) {
        onCreated(created)
        notify(`已创建群组「${created.title}」`)
      }
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="新建群组" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label>
          群组名称
          <input value={title} maxLength={128} required autoFocus placeholder="输入群组名称…" disabled={busy}
            onChange={(event) => setTitle(event.target.value)} />
        </label>

        <div className="native-field-block">
          <div className="native-status-row">
            <span className="native-field-label">选择初始成员</span>
            <span className="member-role-badge admin">已选 {allSelectedIds.length} 人</span>
          </div>
          <div className="search-field">
            <Search size={15} />
            <input aria-label="筛选联系人" placeholder="搜索联系人…" value={query} disabled={busy}
              onChange={(event) => setQuery(event.target.value)} />
          </div>
          {loading ? <p className="muted" style={{ fontSize: 12 }}>正在读取联系人…</p>
            : contacts.length ? (
              <div className="native-card-list" style={{ maxHeight: 220 }}>
                {contacts.map((contact) => {
                  const checked = selectedIds.has(contact.user_id)
                  return (
                    <button key={contact.user_id} type="button" className={`native-pick-row${checked ? ' active' : ''}`}
                      disabled={busy} onClick={() => toggleMember(contact.user_id)}>
                      <ChatAvatar path={path} name={contact.name} fileId={contact.photo_file_id} size="sm" />
                      <span className="native-request-meta">
                        <strong>{contact.name}</strong>
                        <small>{contact.username ? `@${contact.username}` : contact.status_text || '联系人'}</small>
                      </span>
                      <span className={`native-check-circle${checked ? ' checked' : ''}`} aria-hidden="true">
                        {checked ? <Check size={13} /> : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : <p className="muted" style={{ fontSize: 12 }}>未找到匹配联系人，可通过下方搜索其他用户。</p>}
        </div>

        <EntityPicker path={path} kind="people" label="其他用户" value={extraUsers} multiple disabled={busy}
          onChange={setExtraUsers} />

        <Err message={error} />
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy || !title.trim() || !allSelectedIds.length}>
            <Users size={15} />{busy ? '创建中…' : '创建群组'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function NewChannelModal({
  path, onClose, onCreated, notify,
}: {
  path: string; onClose: () => void; onCreated: (chat: Chat) => void; notify: Notify
}) {
  const [isChannel, setIsChannel] = useState(true)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!title.trim()) { setError('请填写名称'); return }
    setBusy(true)
    setError('')
    try {
      const created = await post<Chat>(`${path}/actions/new_channel`, {
        values: { title: title.trim(), description: description.trim(), is_channel: isChannel },
      })
      onCreated(created)
      notify(isChannel ? `已创建频道「${created.title}」` : `已创建超级群组「${created.title}」`)
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={isChannel ? '新建频道' : '新建超级群组'} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <div className="native-field-block">
          <span className="native-field-label">对话类型</span>
          <div className="preset-pills" role="radiogroup" aria-label="对话类型">
            <button type="button" role="radio" aria-checked={isChannel} className={`preset-pill${isChannel ? ' active' : ''}`}
              disabled={busy} onClick={() => setIsChannel(true)}>
              频道（单向广播）
            </button>
            <button type="button" role="radio" aria-checked={!isChannel} className={`preset-pill${!isChannel ? ' active' : ''}`}
              disabled={busy} onClick={() => setIsChannel(false)}>
              超级群组（多人讨论）
            </button>
          </div>
        </div>
        <label>
          {isChannel ? '频道名称' : '超级群组名称'}
          <input value={title} maxLength={128} required autoFocus placeholder={isChannel ? '输入频道名称…' : '输入超级群组名称…'}
            disabled={busy} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label>
          简介说明（可选）
          <textarea rows={3} maxLength={255} value={description} placeholder="介绍内容与用途…" disabled={busy}
            onChange={(event) => setDescription(event.target.value)} />
        </label>
        <Err message={error} />
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={busy || !title.trim()}>
            <Megaphone size={15} />{busy ? '创建中…' : isChannel ? '创建频道' : '创建超级群组'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export type StartChatTab = 'direct' | 'secret' | 'public' | 'invite'

type InvitePreview = {
  title: string
  member_count?: number
  creates_join_request?: boolean
}

export function StartChatModal({
  path, initialTab = 'direct', onClose, onOpenChat, notify,
}: {
  path: string; initialTab?: StartChatTab; onClose: () => void; onOpenChat: (chat: Chat) => void; notify: Notify
}) {
  const [tab, setTab] = useState<StartChatTab>(initialTab)
  const [query, setQuery] = useState('')
  const [contacts, setContacts] = useState<ContactRow[]>([])
  const [loadingContacts, setLoadingContacts] = useState(false)
  const [otherUser, setOtherUser] = useState<Choice[]>([])

  const [username, setUsername] = useState('')
  const [publicResults, setPublicResults] = useState<Choice[]>([])
  const [searchingPublic, setSearchingPublic] = useState(false)

  const [inviteUrl, setInviteUrl] = useState('')
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null)
  const [checkingInvite, setCheckingInvite] = useState(false)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    if (tab !== 'direct' && tab !== 'secret') return
    const controller = new AbortController()
    setLoadingContacts(true)
    const params = new URLSearchParams()
    if (query.trim()) params.set('query', query.trim())
    void api<{ items: ContactRow[] }>(`${path}/contacts?${params}`, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return
        const rows = res.items ?? []
        setContacts(tab === 'secret' ? rows.filter((item) => !item.is_bot) : rows)
      })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoadingContacts(false) })
    return () => controller.abort()
  }, [path, query, tab])

  useEffect(() => {
    if (tab !== 'public') return
    const q = username.trim().replace(/^@+/, '')
    if (q.length < 2) { setPublicResults([]); return }
    const controller = new AbortController()
    setSearchingPublic(true)
    const timer = window.setTimeout(() => {
      void api<{ items: Choice[] }>(`${path}/choices?kind=public&query=${encodeURIComponent(q)}`, { signal: controller.signal })
        .then((res) => { if (!controller.signal.aborted) setPublicResults(res.items ?? []) })
        .catch(() => { if (!controller.signal.aborted) setPublicResults([]) })
        .finally(() => { if (!controller.signal.aborted) setSearchingPublic(false) })
    }, 220)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [path, tab, username])

  async function openWithUser(userId: number, secret: boolean) {
    setBusy(true)
    setError('')
    try {
      const created = await post<Chat>(`${path}/actions/${secret ? 'new_secret' : 'new_direct'}`, { values: { user_id: userId } })
      onOpenChat(created)
      onClose()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function openPublic(event?: FormEvent, exactUsername?: string) {
    event?.preventDefault()
    const clean = (exactUsername ?? username).trim().replace(/^@+/, '')
    if (!clean) { setError('请输入公开用户名'); return }
    setBusy(true)
    setError('')
    try {
      const found = await post<Chat>(`${path}/actions/public_chat`, { values: { username: clean } })
      onOpenChat(found)
      onClose()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function openPublicById(chatId: string) {
    setBusy(true)
    setError('')
    try {
      const found = await api<Chat>(`${path}/chats/${chatId}`)
      onOpenChat(found)
      onClose()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function checkInvite(event: FormEvent) {
    event.preventDefault()
    if (!inviteUrl.trim()) { setError('请粘贴邀请链接'); return }
    setCheckingInvite(true)
    setError('')
    setInvitePreview(null)
    try {
      const info = await post<InvitePreview>(`${path}/actions/check_invite`, { values: { invite_link: inviteUrl.trim() } })
      setInvitePreview(info)
    } catch (failure) { setError(errorText(failure)) }
    finally { setCheckingInvite(false) }
  }

  async function joinInvite() {
    if (!inviteUrl.trim()) return
    setBusy(true)
    setError('')
    try {
      const res = await post<Record<string, unknown>>(`${path}/actions/join_invite`, {
        values: { invite_link: inviteUrl.trim() }, confirmed: true,
      })
      const joined = res['@type'] === 'chat'
        ? (res as unknown as Chat)
        : res.chat_id ? await api<Chat>(`${path}/chats/${res.chat_id}`) : null
      if (joined) {
        onOpenChat(joined)
        notify(`已加入「${joined.title}」`)
      } else {
        notify('已提交入群申请')
      }
      onClose()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return (
    <Modal title="发起新对话" onClose={onClose} wide>
      <div className="native-tabs" role="tablist" aria-label="发起对话方式">
        <button type="button" role="tab" aria-selected={tab === 'direct'} className={`native-tab${tab === 'direct' ? ' active' : ''}`} onClick={() => setTab('direct')}>
          <MessageSquarePlus size={15} />发起私聊
        </button>
        <button type="button" role="tab" aria-selected={tab === 'secret'} className={`native-tab${tab === 'secret' ? ' active' : ''}`} onClick={() => setTab('secret')}>
          <Lock size={15} />秘密聊天
        </button>
        <button type="button" role="tab" aria-selected={tab === 'public'} className={`native-tab${tab === 'public' ? ' active' : ''}`} onClick={() => setTab('public')}>
          <Compass size={15} />公开搜索
        </button>
        <button type="button" role="tab" aria-selected={tab === 'invite'} className={`native-tab${tab === 'invite' ? ' active' : ''}`} onClick={() => setTab('invite')}>
          <Link2 size={15} />邀请链接
        </button>
      </div>

      <Err message={error} />

      {tab === 'direct' || tab === 'secret' ? (
        <div className="form">
          {tab === 'secret' ? (
            <p className="muted" style={{ fontSize: 12.5 }}>秘密聊天使用端到端加密，仅保留在当前面板会话中。</p>
          ) : null}
          <div className="search-field">
            <Search size={15} />
            <input aria-label="搜索联系人" placeholder="搜索联系人姓名或用户名…" value={query} disabled={busy}
              onChange={(event) => setQuery(event.target.value)} />
          </div>
          {loadingContacts ? <p className="muted">正在读取联系人…</p>
            : contacts.length ? (
              <div className="native-card-list">
                {contacts.map((contact) => (
                  <button key={contact.user_id} type="button" className="native-pick-row" disabled={busy}
                    onClick={() => void openWithUser(contact.user_id, tab === 'secret')}>
                    <ChatAvatar path={path} name={contact.name} fileId={contact.photo_file_id} size="sm" />
                    <span className="native-request-meta">
                      <strong>{contact.name}</strong>
                      <small>{contact.username ? `@${contact.username}` : contact.status_text || '联系人'}</small>
                    </span>
                    <span className="member-role-badge">{tab === 'secret' ? '加密私聊' : '发消息'}</span>
                  </button>
                ))}
              </div>
            ) : <p className="muted">暂无匹配的联系人。</p>}
          <div className="native-inline-create" style={{ alignItems: 'flex-end' }}>
            <div style={{ flex: 1 }}>
              <EntityPicker path={path} kind={tab === 'secret' ? 'people' : 'users'} label="其他用户"
                value={otherUser} disabled={busy} onChange={setOtherUser} />
            </div>
            <button type="button" className="button primary compact" disabled={busy || !otherUser.length}
              onClick={() => { if (otherUser[0]) void openWithUser(Number(otherUser[0].value), tab === 'secret') }}>
              {tab === 'secret' ? '发起加密聊' : '打开私聊'}
            </button>
          </div>
        </div>
      ) : tab === 'public' ? (
        <div className="form">
          <form className="native-inline-create" onSubmit={(event) => void openPublic(event)}>
            <div className="search-field" style={{ flex: 1 }}>
              <Search size={15} />
              <input aria-label="公开用户名" placeholder="输入 @用户名、群组或频道名…" value={username} autoFocus disabled={busy}
                onChange={(event) => setUsername(event.target.value)} />
            </div>
            <button type="submit" className="button primary compact" disabled={busy || !username.trim()}>
              {busy ? '查找中…' : '精确打开'}
            </button>
          </form>
          {searchingPublic ? <p className="muted" style={{ fontSize: 12 }}>正在搜索公开对话…</p>
            : publicResults.length ? (
              <div className="native-card-list">
                {publicResults.map((item) => (
                  <button key={item.value} type="button" className="native-pick-row" disabled={busy}
                    onClick={() => void openPublicById(item.value)}>
                    <ChatAvatar path={path} name={item.label} size="sm" />
                    <span className="native-request-meta">
                      <strong>{item.label}</strong>
                      <small>{item.detail || '公开对话'}</small>
                    </span>
                    <span className="member-role-badge">打开</span>
                  </button>
                ))}
              </div>
            ) : username.trim().length >= 2 ? <p className="muted" style={{ fontSize: 12 }}>可直接点击「精确打开」按用户名直达。</p> : null}
        </div>
      ) : (
        <div className="form">
          <form className="native-inline-create" onSubmit={(event) => void checkInvite(event)}>
            <input aria-label="邀请链接" type="url" placeholder="粘贴 https://t.me/+... 邀请链接" value={inviteUrl}
              autoFocus disabled={checkingInvite || busy}
              onChange={(event) => { setInviteUrl(event.target.value); setInvitePreview(null) }} />
            <button type="submit" className="button secondary compact" disabled={checkingInvite || busy || !inviteUrl.trim()}>
              {checkingInvite ? '解析中…' : '预览邀请'}
            </button>
          </form>
          {invitePreview ? (
            <div className="native-subcard">
              <div className="native-request-row" style={{ border: 0, padding: 0, background: 'transparent' }}>
                <ChatAvatar path={path} name={invitePreview.title} size="md" />
                <div className="native-request-meta">
                  <strong>{invitePreview.title}</strong>
                  <small>
                    {[
                      invitePreview.member_count != null ? `${invitePreview.member_count} 位成员` : '',
                      invitePreview.creates_join_request ? '加入需要管理员批准' : '可直接加入',
                    ].filter(Boolean).join(' · ')}
                  </small>
                </div>
                <button type="button" className="button primary compact" disabled={busy} onClick={() => void joinInvite()}>
                  {busy ? '加入中…' : invitePreview.creates_join_request ? '申请加入' : '立即加入'}
                </button>
              </div>
            </div>
          ) : (
            <div className="modal-actions">
              <button type="button" className="button primary" disabled={busy || !inviteUrl.trim()} onClick={() => void joinInvite()}>
                <Link2 size={15} />{busy ? '加入中…' : '直接通过链接加入'}
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
