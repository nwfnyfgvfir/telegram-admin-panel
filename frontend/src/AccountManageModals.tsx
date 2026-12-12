import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  AtSign,
  Ban,
  ChevronRight,
  FileText,
  Folder,
  Globe,
  Lock,
  MessageSquare,
  Plus,
  Search,
  Trash2,
  Upload,
  UserPlus,
  UserRound,
} from 'lucide-react'
import { api, errorText, post, type Chat, type Notify } from './api'
import { choiceEndpoint, EntityPicker, type Choice } from './EntityPicker'
import { ChatAvatar, dateLabel, Err } from './ui'

type ProfileData = {
  id: number
  first_name: string
  last_name: string
  username: string
  bio: string
  phone_number: string
  photo_file_id: number | null
}

const profileFields = [
  { id: 'rename', label: '姓名', icon: UserRound },
  { id: 'username', label: '用户名', icon: AtSign },
  { id: 'bio', label: '个人简介', icon: FileText },
] as const

export function ProfilePanel({ path, accountName, notify }: {
  path: string; accountName: string; notify: Notify
}) {
  const [profile, setProfile] = useState<ProfileData | null>(null)
  const [editing, setEditing] = useState<typeof profileFields[number]['id'] | null>(null)
  const [retry, setRetry] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    void api<ProfileData>(`${path}/profile`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setProfile(data) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
    return () => controller.abort()
  }, [path, retry])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!profile || !editing || saving) return
    const data = new FormData(event.currentTarget)
    const read = (name: string) => String(data.get(name) ?? '')
    const values = editing === 'rename' ? { first_name: read('first_name').trim(), last_name: read('last_name').trim() }
      : editing === 'username' ? { username: read('username').trim().replace(/^@+/, '') } : { bio: read('bio') }
    if (editing === 'rename' && !values.first_name) { setError('名字不能为空'); return }
    setSaving(true)
    setError('')
    try {
      await post(`${path}/actions/${editing}`, { values })
      setProfile({ ...profile, ...values })
      setEditing(null)
      notify('个人资料已保存')
    } catch (failure) { setError(errorText(failure)) }
    finally { setSaving(false) }
  }

  if (!profile) return error ? <div className="form">
    <Err message={error} />
    <button className="button secondary" onClick={() => setRetry((value) => value + 1)}>重新加载</button>
  </div> : <p className="muted" role="status">正在读取个人资料…</p>

  const name = [profile.first_name, profile.last_name].filter(Boolean).join(' ') || accountName
  const details = { rename: name, username: profile.username ? `@${profile.username}` : '设置用户名', bio: profile.bio || '添加个人简介' }
  return <div className="account-profile">
    <div className="telegram-identity">
      <ChatAvatar path={path} name={name} fileId={profile.photo_file_id} size="lg" />
      <h3>{name}</h3>
      {profile.phone_number ? <span>+{profile.phone_number.replace(/^\+/, '')}</span> : null}
      {profile.username ? <span>@{profile.username}</span> : null}
    </div>
    <div className="profile-fields">
      {profileFields.map(({ id, label, icon: Icon }) => editing === id ? (
        <form key={id} className="form" onSubmit={save}>
          {id === 'rename' ? <div className="paired-fields">
            <label>名字<input name="first_name" maxLength={64} required autoFocus defaultValue={profile.first_name} disabled={saving} /></label>
            <label>姓氏（可选）<input name="last_name" maxLength={64} defaultValue={profile.last_name} disabled={saving} /></label>
          </div> : id === 'username' ? <label>用户名
            <input name="username" autoFocus defaultValue={profile.username} maxLength={32} placeholder="例如 telegram_user" disabled={saving} />
          </label> : <label>个人简介
            <textarea name="bio" autoFocus rows={3} maxLength={140} defaultValue={profile.bio} placeholder="介绍自己…" disabled={saving} />
          </label>}
          <Err message={error} />
          <div className="modal-actions">
            <button type="button" className="button secondary compact" disabled={saving} onClick={() => { setError(''); setEditing(null) }}>取消</button>
            <button className="button primary compact" disabled={saving}>{saving ? '保存中…' : '保存'}</button>
          </div>
        </form>
      ) : (
        <button key={id} type="button" disabled={editing !== null} aria-label={`修改${id === 'bio' ? '简介' : label}`} onClick={() => setEditing(id)}>
          <Icon size={20} /><span><small>{label}</small>{details[id]}</span><ChevronRight size={17} />
        </button>
      ))}
    </div>
  </div>
}

type ContactItem = {
  user_id: number
  name: string
  first_name: string
  last_name: string
  username: string | null
  phone_number: string
  photo_file_id: number | null
  status_text: string
  is_bot: boolean
}

export function ContactsPanel({
  path, onClose, onOpenChat, onImportVCard, notify,
}: {
  path: string; onClose: () => void; onOpenChat: (chat: Chat) => void; onImportVCard: () => void; notify: Notify
}) {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ContactItem[]>([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)
  const [pickedUser, setPickedUser] = useState<Choice[]>([])
  const [addFirstName, setAddFirstName] = useState('')
  const [addLastName, setAddLastName] = useState('')
  const [addPhone, setAddPhone] = useState('')
  const [sharePhone, setSharePhone] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    const params = new URLSearchParams()
    if (query.trim()) params.set('query', query.trim())
    void api<{ items: ContactItem[] }>(`${path}/contacts?${params}`, { signal: controller.signal })
      .then((res) => { if (!controller.signal.aborted) setItems(res.items ?? []) })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path, query, revision])

  async function startChat(userId: number, secret = false) {
    setBusy(true)
    setError('')
    try {
      const chat = await post<Chat>(`${path}/actions/${secret ? 'new_secret' : 'new_direct'}`, { values: { user_id: userId } })
      onOpenChat(chat)
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  async function removeContact(contact: ContactItem) {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/delete_contact`, { values: { user_id: contact.user_id }, confirmed: true })
      setConfirmDeleteId(null)
      setRevision((v) => v + 1)
      notify(`已移除联系人 ${contact.name}`)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  async function submitAdd(event: FormEvent) {
    event.preventDefault()
    if (!pickedUser[0]) { setError('请先选择用户'); return }
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/add_contact`, {
        values: {
          user_id: Number(pickedUser[0].value),
          first_name: addFirstName.trim() || pickedUser[0].first_name || pickedUser[0].label,
          last_name: addLastName.trim() || pickedUser[0].last_name || '',
          phone_number: addPhone.trim(),
          share_phone_number: sharePhone,
        },
      })
      setAdding(false)
      setPickedUser([])
      setAddFirstName('')
      setAddLastName('')
      setAddPhone('')
      setSharePhone(false)
      setRevision((v) => v + 1)
      notify('已添加联系人')
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="form">
        <div className="native-toolbar">
          <div className="search-field" style={{ flex: 1 }}>
            <Search size={15} />
            <input aria-label="搜索联系人" placeholder="搜索联系人姓名或用户名…" value={query} onChange={(event) => setQuery(event.target.value)} />
          </div>
          <button type="button" className="button primary compact" onClick={() => setAdding((v) => !v)}>
            <UserPlus size={15} />{adding ? '收起添加' : '添加联系人'}
          </button>
          <button type="button" className="button secondary compact" onClick={onImportVCard}>
            <Upload size={15} />导入联系人
          </button>
        </div>

        {adding ? (
          <form className="native-subcard form" onSubmit={submitAdd}>
            <EntityPicker path={path} kind="users" label="搜索并选择 Telegram 用户" value={pickedUser} disabled={busy}
              onChange={(next) => {
                setPickedUser(next)
                if (next[0]) {
                  setAddFirstName(next[0].first_name || next[0].label)
                  setAddLastName(next[0].last_name || '')
                }
              }} />
            <div className="paired-fields">
              <label>名字<input value={addFirstName} placeholder="备注名字" disabled={busy} onChange={(event) => setAddFirstName(event.target.value)} /></label>
              <label>姓氏<input value={addLastName} placeholder="可选" disabled={busy} onChange={(event) => setAddLastName(event.target.value)} /></label>
            </div>
            <label>手机号（可选）<input value={addPhone} placeholder="+86..." disabled={busy} onChange={(event) => setAddPhone(event.target.value)} /></label>
            <label className="check-line">
              <input type="checkbox" checked={sharePhone} disabled={busy} onChange={(event) => setSharePhone(event.target.checked)} />
              向对方分享我的手机号
            </label>
            <div className="modal-actions">
              <button type="button" className="button secondary compact" disabled={busy} onClick={() => setAdding(false)}>取消</button>
              <button type="submit" className="button primary compact" disabled={busy || !pickedUser.length}>{busy ? '保存中…' : '确认添加'}</button>
            </div>
          </form>
        ) : null}

        <Err message={error} />

        {loading ? <p className="muted">正在读取联系人…</p>
          : !items.length ? <p className="muted">暂无匹配的联系人。</p>
          : (
            <div className="native-card-list">
              {items.map((contact) => (
                <div key={contact.user_id} className="info-member-wrap">
                  <div className="native-request-row">
                    <button type="button" className="native-contact-main" disabled={busy} onClick={() => void startChat(contact.user_id)}>
                      <ChatAvatar path={path} name={contact.name} fileId={contact.photo_file_id} size="sm" />
                      <span className="native-request-meta">
                        <strong>{contact.name}</strong>
                        <small>{[contact.username ? `@${contact.username}` : '', contact.status_text || contact.phone_number].filter(Boolean).join(' · ') || '联系人'}</small>
                      </span>
                    </button>
                    <div className="native-topic-actions">
                      <button type="button" className="icon-button" title="发私聊" aria-label={`向 ${contact.name} 发私聊`} disabled={busy}
                        onClick={() => void startChat(contact.user_id, false)}><MessageSquare size={15} /></button>
                      <button type="button" className="icon-button" title="发起秘密聊天" aria-label={`与 ${contact.name} 秘密聊天`} disabled={busy}
                        onClick={() => void startChat(contact.user_id, true)}><Lock size={15} /></button>
                      <button type="button" className="icon-button text-danger" title="删除联系人" aria-label={`删除 ${contact.name}`} disabled={busy}
                        onClick={() => setConfirmDeleteId(contact.user_id)}><Trash2 size={15} /></button>
                    </div>
                  </div>
                  {confirmDeleteId === contact.user_id ? (
                    <div className="info-member-confirm">
                      <span>确定从通讯录移除 {contact.name}？</span>
                      <div>
                        <button type="button" className="button danger compact" disabled={busy} onClick={() => void removeContact(contact)}>确认删除</button>
                        <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirmDeleteId(null)}>取消</button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
      </div>
    </>
  )
}

export type FolderItem = { id: number; name: { text: { text: string } } }
type FolderDetail = { name: { text: { text: string } }; include_groups?: boolean; include_channels?: boolean; included_chat_ids?: number[] }

export function FoldersPanel({
  path, folders, onChanged, notify,
}: {
  path: string; folders: FolderItem[]; onChanged: () => void; notify: Notify
}) {
  const [list, setList] = useState<FolderItem[]>(folders)
  const [selectedId, setSelectedId] = useState<number | 'new'>(folders[0]?.id ?? 'new')
  const [name, setName] = useState('')
  const [includeGroups, setIncludeGroups] = useState(false)
  const [includeChannels, setIncludeChannels] = useState(false)
  const [includedChats, setIncludedChats] = useState<Choice[]>([])
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const refreshList = useCallback(async () => {
    try {
      const res = await api<{ items: FolderItem[] }>(`${path}/chat-folders`)
      setList(res.items ?? [])
      onChanged()
    } catch { /* ignore */ }
  }, [onChanged, path])

  useEffect(() => {
    setConfirmDelete(false)
    setDetailError('')
    setError('')
    if (selectedId === 'new') {
      setName('')
      setIncludeGroups(false)
      setIncludeChannels(false)
      setIncludedChats([])
      setLoadingDetail(false)
      return
    }
    const controller = new AbortController()
    setLoadingDetail(true)
    void api<FolderDetail>(`${path}/actions/folder_info`, {
      method: 'POST', body: JSON.stringify({ values: { chat_folder_id: selectedId } }), signal: controller.signal,
    }).then(async (detail) => {
      const ids = detail.included_chat_ids ?? []
      const choices = ids.length
        ? await api<{ items: Choice[] }>(choiceEndpoint(path, 'chats', { selected: ids }), { signal: controller.signal })
        : { items: [] }
      if (controller.signal.aborted) return
      const byId = new Map(choices.items.map((item) => [item.value, item]))
      setName(detail.name?.text?.text ?? '')
      setIncludeGroups(Boolean(detail.include_groups))
      setIncludeChannels(Boolean(detail.include_channels))
      setIncludedChats(ids.map((id) => byId.get(String(id)) ?? { value: String(id), label: '无法访问的对话', detail: '' }))
    }).catch((failure: unknown) => { if (!controller.signal.aborted) setDetailError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoadingDetail(false) })
    return () => controller.abort()
  }, [path, selectedId])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!name.trim()) { setError('请填写文件夹名称'); return }
    setBusy(true)
    setError('')
    try {
      const values: Record<string, unknown> = {
        name: name.trim(),
        include_groups: includeGroups,
        include_channels: includeChannels,
        included_chat_ids: includedChats.map((item) => item.value).join(','),
      }
      if (selectedId === 'new') {
        const created = await post<{ id?: number }>(`${path}/actions/folder_create`, { values })
        await refreshList()
        if (created.id) setSelectedId(created.id)
        notify('聊天文件夹已创建')
      } else {
        await post(`${path}/actions/folder_edit`, { values: { ...values, chat_folder_id: selectedId }, confirmed: true })
        await refreshList()
        notify('聊天文件夹已保存')
      }
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  async function removeFolder() {
    if (selectedId === 'new') return
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/folder_delete`, { values: { chat_folder_id: selectedId }, confirmed: true })
      setConfirmDelete(false)
      await refreshList()
      setSelectedId('new')
      notify('聊天文件夹已移除')
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="native-split-layout">
        <div className="native-split-list">
          <button type="button" disabled={busy} className={`native-split-item${selectedId === 'new' ? ' active' : ''}`} onClick={() => setSelectedId('new')}>
            <Plus size={15} /><span>新建文件夹</span>
          </button>
          {list.map((folder) => (
            <button key={folder.id} type="button" disabled={busy} className={`native-split-item${selectedId === folder.id ? ' active' : ''}`}
              onClick={() => setSelectedId(folder.id)}>
              <Folder size={15} /><span>{folder.name.text.text}</span>
            </button>
          ))}
        </div>

        <div className="native-split-detail">
          {loadingDetail ? <p className="muted">正在读取文件夹配置…</p> : detailError ? <Err message={detailError} /> : (
            <form className="form" onSubmit={save}>
              <h3>{selectedId === 'new' ? '新建聊天文件夹' : '编辑聊天文件夹'}</h3>
              <label>
                文件夹名称
                <input value={name} maxLength={12} required placeholder="例如 工作、社群" disabled={busy}
                  onChange={(event) => setName(event.target.value)} />
              </label>
              <div className="admin-rights-list" style={{ maxHeight: 'none' }}>
                <label className="admin-right-row">
                  <span>自动包含所有群组</span>
                  <input type="checkbox" checked={includeGroups} disabled={busy} onChange={(event) => setIncludeGroups(event.target.checked)} />
                </label>
                <label className="admin-right-row">
                  <span>自动包含所有频道</span>
                  <input type="checkbox" checked={includeChannels} disabled={busy} onChange={(event) => setIncludeChannels(event.target.checked)} />
                </label>
              </div>
              <EntityPicker path={path} kind="chats" label="包含的指定对话" value={includedChats} multiple disabled={busy}
                onChange={setIncludedChats} />
              <Err message={error} />
              {confirmDelete ? (
                <div className="info-member-confirm">
                  <span>确认移除此文件夹？（不会删除其中的对话）</span>
                  <div>
                    <button type="button" className="button danger compact" disabled={busy} onClick={() => void removeFolder()}>确认移除</button>
                    <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
                  </div>
                </div>
              ) : null}
              <div className="modal-actions">
                {selectedId !== 'new' && !confirmDelete ? (
                  <button type="button" className="button text-danger" style={{ marginRight: 'auto' }} disabled={busy}
                    onClick={() => setConfirmDelete(true)}>
                    <Trash2 size={14} />删除文件夹
                  </button>
                ) : null}
                <button type="submit" className="button primary" disabled={busy}>{busy ? '保存中…' : selectedId === 'new' ? '创建文件夹' : '保存修改'}</button>
              </div>
            </form>
          )}
        </div>
      </div>
    </>
  )
}

export type PrivacyTab = 'privacy' | 'blocked' | 'websites'

const PRIVACY_NAMES: Record<string, string> = {
  userPrivacySettingShowPhoneNumber: '手机号码',
  userPrivacySettingShowStatus: '最后上线时间',
  userPrivacySettingShowProfilePhoto: '个人头像',
  userPrivacySettingShowLinkInForwardedMessages: '转发消息链接来源',
  userPrivacySettingAllowChatInvites: '拉入群组与频道',
  userPrivacySettingAllowCalls: '语音与视频通话',
  userPrivacySettingAllowFindingByPhoneNumber: '通过手机号找到我',
  userPrivacySettingShowBio: '个人简介',
  userPrivacySettingShowBirthdate: '生日',
}

const PRIVACY_LEVELS = ['所有人', '联系人', '无人'] as const

type PrivacyRuleSummary = {
  setting: string
  level: string
  allowed_users?: number[]
  restricted_users?: number[]
  allowed_groups?: number[]
  restricted_groups?: number[]
}
type PrivacySummary = {
  rules: PrivacyRuleSummary[]
}
type BlockedUser = { user_id: number; name: string; username: string | null; photo_file_id: number | null }
type ConnectedWebsite = {
  id: string; domain_name: string; browser: string; platform: string; ip_address: string; location: string; last_active_date: number
}

const exceptionFields = [
  ['allowed_users', 'users', '始终允许的用户'],
  ['allowed_groups', 'groups', '始终允许的群组'],
  ['restricted_users', 'users', '绝不允许的用户'],
  ['restricted_groups', 'groups', '绝不允许的群组'],
] as const

function PrivacyEditor({ path, rule, onSaved, onCancel }: {
  path: string; rule: PrivacyRuleSummary; onSaved: () => void; onCancel: () => void
}) {
  const [level, setLevel] = useState(rule.level)
  const [exceptions, setExceptions] = useState<Record<string, Choice[]> | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void Promise.all(exceptionFields.map(async ([key, kind]) => {
      const ids = rule[key] ?? []
      if (!ids.length) return [key, []] as const
      const { items } = await api<{ items: Choice[] }>(choiceEndpoint(path, kind, { selected: ids }), { signal })
      const byId = new Map(items.map((item) => [item.value, item]))
      // Keep existing exceptions even if Telegram cannot resolve a name.
      return [key, ids.map((id) => byId.get(String(id)) ?? {
        value: String(id), label: kind === 'users' ? '无法访问的用户' : '无法访问的群组', detail: '',
      })] as const
    })).then((entries) => { if (!signal.aborted) setExceptions(Object.fromEntries(entries)) })
      .catch((failure) => { if (!signal.aborted) setError(errorText(failure)) })
    return () => controller.abort()
  }, [path, rule])

  async function save() {
    if (!exceptions || saving) return
    setSaving(true)
    setError('')
    const lists = Object.fromEntries(exceptionFields.map(([key]) => [key, exceptions[key].map((item) => item.value).join(',')]))
    try {
      await post(`${path}/actions/set_privacy`, { values: { setting: rule.setting, level, ...lists }, confirmed: true })
      onSaved()
    } catch (failure) { setError(errorText(failure)) }
    finally { setSaving(false) }
  }

  return <div className="privacy-exceptions-box form">
    <div className="preset-pills" role="radiogroup" aria-label={PRIVACY_NAMES[rule.setting]}>
      {PRIVACY_LEVELS.map((value) => <button key={value} type="button" role="radio" aria-checked={value === level}
        className={`preset-pill${value === level ? ' active' : ''}`} disabled={saving} onClick={() => setLevel(value)}>{value}</button>)}
    </div>
    {exceptions ? exceptionFields.map(([key, kind, label]) => <EntityPicker key={key} path={path} kind={kind}
      label={label} value={exceptions[key]} multiple disabled={saving} onChange={(items) => setExceptions({ ...exceptions, [key]: items })} />)
      : !error ? <p className="muted">正在读取例外名单…</p> : null}
    <Err message={error} />
    <div className="modal-actions">
      <button type="button" className="button secondary compact" disabled={saving} onClick={onCancel}>取消</button>
      <button type="button" className="button primary compact" disabled={!exceptions || saving}
        onClick={() => void save()}>{saving ? '保存中…' : '保存隐私设置'}</button>
    </div>
  </div>
}

export function PrivacySecurityPanel({
  path, tab, notify,
}: {
  path: string; tab: PrivacyTab; notify: Notify
}) {
  const [summary, setSummary] = useState<PrivacySummary | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(true)
  const [expandedRule, setExpandedRule] = useState<string | null>(null)

  const [blocked, setBlocked] = useState<BlockedUser[]>([])
  const [loadingBlocked, setLoadingBlocked] = useState(false)
  const [blockTarget, setBlockTarget] = useState<Choice[]>([])

  const [websites, setWebsites] = useState<ConnectedWebsite[]>([])
  const [loadingWebsites, setLoadingWebsites] = useState(false)

  const [disconnectTarget, setDisconnectTarget] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const loadSummary = useCallback(async () => {
    setLoadingSummary(true)
    setError('')
    try {
      setSummary(await api<PrivacySummary>(`${path}/privacy-summary`))
    } catch (failure) { setError(errorText(failure)) }
    finally { setLoadingSummary(false) }
  }, [path])

  const loadBlocked = useCallback(async () => {
    setLoadingBlocked(true)
    setError('')
    try {
      const res = await api<{ items: BlockedUser[] }>(`${path}/blocked-users`)
      setBlocked(res.items ?? [])
    } catch (failure) { setError(errorText(failure)) }
    finally { setLoadingBlocked(false) }
  }, [path])

  const loadWebsites = useCallback(async () => {
    setLoadingWebsites(true)
    setError('')
    try {
      const res = await api<{ items: ConnectedWebsite[] }>(`${path}/connected-websites`)
      setWebsites(res.items ?? [])
    } catch (failure) { setError(errorText(failure)) }
    finally { setLoadingWebsites(false) }
  }, [path])

  useEffect(() => {
    setError('')
    if (tab === 'privacy') void loadSummary()
    else if (tab === 'blocked') void loadBlocked()
    else if (tab === 'websites') void loadWebsites()
  }, [loadBlocked, loadSummary, loadWebsites, tab])

  async function unblockUser(user: BlockedUser) {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/unblock`, { values: { user_id: user.user_id } })
      setBlocked((old) => old.filter((item) => item.user_id !== user.user_id))
      notify(`已将 ${user.name} 移出黑名单`)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function blockSelected() {
    if (!blockTarget[0]) return
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/block`, { values: { user_id: Number(blockTarget[0].value) }, confirmed: true })
      setBlockTarget([])
      notify(`已屏蔽 ${blockTarget[0].label}`)
      await loadBlocked()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function disconnectSite(site: ConnectedWebsite) {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/disconnect_website`, { values: { website_id: site.id }, confirmed: true })
      setWebsites((old) => old.filter((item) => item.id !== site.id))
      setDisconnectTarget(null)
      notify(`已解除 ${site.domain_name} 的授权`)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return (
    <>
      <Err message={error} />

      {tab === 'privacy' ? (
        loadingSummary && !summary ? <p className="muted">正在读取隐私设置…</p> : (
          <div className="native-privacy-list">
            {(summary?.rules ?? []).map((rule) => {
              const exCount = (rule.allowed_users?.length ?? 0) + (rule.restricted_users?.length ?? 0)
                + (rule.allowed_groups?.length ?? 0) + (rule.restricted_groups?.length ?? 0)
              const isExpanded = expandedRule === rule.setting
              return (
                <div key={rule.setting} className="native-privacy-card">
                  <button type="button" className="native-privacy-row" aria-expanded={isExpanded}
                    onClick={() => setExpandedRule(isExpanded ? null : rule.setting)}>
                    <span className="native-privacy-name">{PRIVACY_NAMES[rule.setting]}</span>
                    <span>{rule.level}{exCount ? ` · ${exCount} 个例外` : ''}<ChevronRight size={16} /></span>
                  </button>
                  {isExpanded ? <PrivacyEditor path={path} rule={rule} onCancel={() => setExpandedRule(null)}
                    onSaved={() => {
                      setExpandedRule(null)
                      notify(`已更新「${PRIVACY_NAMES[rule.setting]}」隐私规则`)
                      void loadSummary()
                    }} /> : null}
                </div>
              )
            })}
          </div>
        )
      ) : tab === 'blocked' ? (
        <div className="form">
          <div className="native-inline-create" style={{ alignItems: 'flex-end' }}>
            <div style={{ flex: 1 }}>
              <EntityPicker path={path} kind="users" label="屏蔽指定用户" value={blockTarget} disabled={busy} onChange={setBlockTarget} />
            </div>
            <button type="button" className="button danger compact" disabled={busy || !blockTarget.length} onClick={() => void blockSelected()}>
              <Ban size={14} />屏蔽
            </button>
          </div>
          {loadingBlocked ? <p className="muted">正在读取黑名单…</p>
            : !blocked.length ? <p className="muted">黑名单为空。</p>
            : (
              <div className="native-card-list">
                {blocked.map((user) => (
                  <div key={user.user_id} className="native-request-row">
                    <ChatAvatar path={path} name={user.name} fileId={user.photo_file_id} size="sm" />
                    <div className="native-request-meta">
                      <strong>{user.name}</strong>
                      <small>{user.username ? `@${user.username}` : `ID: ${user.user_id}`}</small>
                    </div>
                    <button type="button" className="button secondary compact" disabled={busy} onClick={() => void unblockUser(user)}>
                      解除屏蔽
                    </button>
                  </div>
                ))}
              </div>
            )}
        </div>
      ) : (
        <div className="form">
          {loadingWebsites ? <p className="muted">正在读取已授权网站…</p>
            : !websites.length ? <p className="muted">当前没有已授权的第三方网站。</p>
            : (
              <div className="native-card-list">
                {websites.map((site) => (
                  <div key={site.id} className="native-request-row">
                    <span className="shared-item-icon"><Globe size={16} /></span>
                    <div className="native-request-meta">
                      <strong>{site.domain_name}</strong>
                      <small>{[site.browser, site.platform, site.location || site.ip_address, site.last_active_date ? dateLabel(site.last_active_date) : ''].filter(Boolean).join(' · ')}</small>
                    </div>
                    {disconnectTarget === site.id ? <>
                      <button type="button" className="button danger compact" disabled={busy} onClick={() => void disconnectSite(site)}>确认断开</button>
                      <button type="button" className="button secondary compact" disabled={busy} onClick={() => setDisconnectTarget(null)}>取消</button>
                    </> : <button type="button" className="button text-danger compact" disabled={busy} onClick={() => setDisconnectTarget(site.id)}>
                      断开授权
                    </button>}
                  </div>
                ))}
              </div>
            )}
        </div>
      )}
    </>
  )
}
