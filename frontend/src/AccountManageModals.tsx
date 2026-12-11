import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  Ban,
  Folder,
  Globe,
  KeyRound,
  Lock,
  MessageSquare,
  Plus,
  Search,
  Shield,
  Trash2,
  Upload,
  UserPlus,
} from 'lucide-react'
import { api, errorText, post, type Chat, type Notify } from './api'
import { ContactImport } from './ContactImport'
import { choiceEndpoint, EntityPicker, type Choice } from './EntityPicker'
import { LoginDevices } from './LoginDevices'
import { ChatAvatar, dateLabel, Err, Modal } from './ui'

type ProfileData = {
  id: number
  first_name: string
  last_name: string
  username: string
  bio: string
  phone_number: string
  photo_file_id: number | null
}

export function ProfileModal({
  path, accountName, onClose, notify,
}: {
  path: string; accountName: string; onClose: () => void; notify: Notify
}) {
  const [initial, setInitial] = useState<ProfileData | null>(null)
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [username, setUsername] = useState('')
  const [bio, setBio] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void api<ProfileData>(`${path}/profile`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return
        setInitial(data)
        setFirstName(data.first_name || '')
        setLastName(data.last_name || '')
        setUsername(data.username || '')
        setBio(data.bio || '')
      })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!firstName.trim()) { setError('名字不能为空'); return }
    setSaving(true)
    setError('')
    try {
      const fn = firstName.trim()
      const ln = lastName.trim()
      const un = username.trim().replace(/^@+/, '')
      if (!initial || fn !== initial.first_name || ln !== initial.last_name) {
        await post(`${path}/actions/rename`, { values: { first_name: fn, last_name: ln } })
      }
      if (!initial || un !== initial.username) {
        await post(`${path}/actions/username`, { values: { username: un } })
      }
      if (!initial || bio !== initial.bio) {
        await post(`${path}/actions/bio`, { values: { bio } })
      }
      notify('个人资料已保存')
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title="个人资料" onClose={onClose}>
      {loading ? <p className="muted">正在读取个人资料…</p> : (
        <form className="form" onSubmit={save}>
          <div className="native-member-banner">
            <ChatAvatar path={path} name={firstName || accountName} fileId={initial?.photo_file_id} size="md" />
            <div>
              <strong>{[firstName, lastName].filter(Boolean).join(' ') || accountName}</strong>
              <small>
                {[username ? `@${username.replace(/^@+/, '')}` : '', initial?.phone_number ? `+${initial.phone_number.replace(/^\+/, '')}` : ''].filter(Boolean).join(' · ') || 'Telegram 个人账号'}
              </small>
            </div>
          </div>
          <div className="paired-fields">
            <label>名字<input value={firstName} maxLength={64} required disabled={saving} onChange={(event) => setFirstName(event.target.value)} /></label>
            <label>姓氏（可选）<input value={lastName} maxLength={64} disabled={saving} onChange={(event) => setLastName(event.target.value)} /></label>
          </div>
          <label>
            用户名（不含 @）
            <input value={username} maxLength={32} placeholder="例如 telegram_user" disabled={saving}
              onChange={(event) => setUsername(event.target.value)} />
          </label>
          <label>
            个人简介
            <textarea rows={3} maxLength={140} value={bio} placeholder="介绍自己…" disabled={saving}
              onChange={(event) => setBio(event.target.value)} />
          </label>
          <Err message={error} />
          <div className="modal-actions">
            <button type="button" className="button secondary" disabled={saving} onClick={onClose}>取消</button>
            <button type="submit" className="button primary" disabled={saving}>{saving ? '保存中…' : '保存资料'}</button>
          </div>
        </form>
      )}
    </Modal>
  )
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

export function ContactsModal({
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
      setRevision((v) => v + 1)
      notify('已添加联系人')
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="联系人" onClose={onClose} wide>
      <div className="form">
        <div className="native-toolbar">
          <div className="search-field" style={{ flex: 1 }}>
            <Search size={15} />
            <input aria-label="搜索联系人" placeholder="搜索联系人姓名或用户名…" value={query} onChange={(event) => setQuery(event.target.value)} />
          </div>
          <button type="button" className="button primary compact" onClick={() => setAdding((v) => !v)}>
            <UserPlus size={15} />{adding ? '收起添加' : '添加联系人'}
          </button>
          <button type="button" className="button secondary compact" onClick={() => { onClose(); onImportVCard() }}>
            <Upload size={15} />导入 vCard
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
    </Modal>
  )
}

type FolderItem = { id: number; name: { text: { text: string } } }
type FolderDetail = { name: { text: { text: string } }; include_groups?: boolean; include_channels?: boolean; included_chat_ids?: number[] }

export function FoldersModal({
  path, folders, onClose, onChanged, notify,
}: {
  path: string; folders: FolderItem[]; onClose: () => void; onChanged: () => void; notify: Notify
}) {
  const [list, setList] = useState<FolderItem[]>(folders)
  const [selectedId, setSelectedId] = useState<number | 'new'>(folders[0]?.id ?? 'new')
  const [name, setName] = useState('')
  const [includeGroups, setIncludeGroups] = useState(false)
  const [includeChannels, setIncludeChannels] = useState(false)
  const [includedChats, setIncludedChats] = useState<Choice[]>([])
  const [loadingDetail, setLoadingDetail] = useState(false)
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
      setIncludedChats(ids.map((id) => byId.get(String(id)) ?? { value: String(id), label: `对话 ${id}`, detail: '' }))
    }).catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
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
    <Modal title="聊天文件夹管理" onClose={onClose} wide>
      <div className="native-split-layout">
        <div className="native-split-list">
          <button type="button" className={`native-split-item${selectedId === 'new' ? ' active' : ''}`} onClick={() => setSelectedId('new')}>
            <Plus size={15} /><span>新建文件夹</span>
          </button>
          {list.map((folder) => (
            <button key={folder.id} type="button" className={`native-split-item${selectedId === folder.id ? ' active' : ''}`}
              onClick={() => setSelectedId(folder.id)}>
              <Folder size={15} /><span>{folder.name.text.text}</span>
            </button>
          ))}
        </div>

        <div className="native-split-detail">
          {loadingDetail ? <p className="muted">正在读取文件夹配置…</p> : (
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
                <button type="button" className="button secondary" disabled={busy} onClick={onClose}>关闭</button>
                <button type="submit" className="button primary" disabled={busy}>{busy ? '保存中…' : selectedId === 'new' ? '创建文件夹' : '保存修改'}</button>
              </div>
            </form>
          )}
        </div>
      </div>
    </Modal>
  )
}

export type PrivacyTab = 'privacy' | 'password' | 'blocked' | 'websites'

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
  password: { has_password: boolean; password_hint: string; has_recovery_email: boolean; email_pattern: string }
}
type BlockedUser = { user_id: number; name: string; username: string | null; photo_file_id: number | null }
type ConnectedWebsite = {
  id: string; domain_name: string; browser: string; platform: string; ip_address: string; location: string; last_active_date: number
}

export function PrivacySecurityModal({
  path, initialTab = 'privacy', onClose, notify,
}: {
  path: string; initialTab?: PrivacyTab; onClose: () => void; notify: Notify
}) {
  const [tab, setTab] = useState<PrivacyTab>(initialTab)
  const [summary, setSummary] = useState<PrivacySummary | null>(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [savingRule, setSavingRule] = useState<string | null>(null)

  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newHint, setNewHint] = useState('')
  const [recoveryEmail, setRecoveryEmail] = useState('')
  const [savingPassword, setSavingPassword] = useState(false)

  const [expandedRule, setExpandedRule] = useState<string | null>(null)
  const [exAllowedUsers, setExAllowedUsers] = useState<Choice[]>([])
  const [exRestrictedUsers, setExRestrictedUsers] = useState<Choice[]>([])
  const [exAllowedGroups, setExAllowedGroups] = useState<Choice[]>([])
  const [exRestrictedGroups, setExRestrictedGroups] = useState<Choice[]>([])

  const [recoverySection, setRecoverySection] = useState<'none' | 'email' | 'recover'>('none')
  const [recPassword, setRecPassword] = useState('')
  const [recNewEmail, setRecNewEmail] = useState('')
  const [recCode, setRecCode] = useState('')
  const [recReadEmail, setRecReadEmail] = useState('')
  const [recoverCode, setRecoverCode] = useState('')
  const [recoverNewPwd, setRecoverNewPwd] = useState('')
  const [recoverNewHint, setRecoverNewHint] = useState('')
  const [recoverVerified, setRecoverVerified] = useState(false)

  const [blocked, setBlocked] = useState<BlockedUser[]>([])
  const [loadingBlocked, setLoadingBlocked] = useState(false)
  const [blockTarget, setBlockTarget] = useState<Choice[]>([])

  const [websites, setWebsites] = useState<ConnectedWebsite[]>([])
  const [loadingWebsites, setLoadingWebsites] = useState(false)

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
    if (tab === 'privacy' || tab === 'password') void loadSummary()
    else if (tab === 'blocked') void loadBlocked()
    else if (tab === 'websites') void loadWebsites()
  }, [loadBlocked, loadSummary, loadWebsites, tab])

  async function updatePrivacy(setting: string, level: string, extraValues?: Record<string, string>) {
    setSavingRule(setting)
    setError('')
    try {
      await post(`${path}/actions/set_privacy`, { values: { setting, level, ...(extraValues ?? {}) }, confirmed: true })
      setSummary((old) => old ? {
        ...old,
        rules: old.rules.map((item) => item.setting === setting ? { ...item, level } : item),
      } : old)
      notify(`已更新「${PRIVACY_NAMES[setting] ?? setting}」隐私规则`)
      if (extraValues) await loadSummary()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSavingRule(null)
    }
  }

  async function toggleExceptions(rule: PrivacyRuleSummary) {
    if (expandedRule === rule.setting) { setExpandedRule(null); return }
    setExpandedRule(rule.setting)
    setError('')
    const loadChoices = async (kind: 'users' | 'groups', ids?: number[]) => {
      if (!ids?.length) return [] as Choice[]
      try {
        const res = await api<{ items: Choice[] }>(choiceEndpoint(path, kind, { selected: ids }))
        return res.items ?? []
      } catch { return ids.map((id) => ({ value: String(id), label: `${kind === 'users' ? '用户' : '群组'} ${id}`, detail: '' })) }
    }
    const [au, ru, ag, rg] = await Promise.all([
      loadChoices('users', rule.allowed_users),
      loadChoices('users', rule.restricted_users),
      loadChoices('groups', rule.allowed_groups),
      loadChoices('groups', rule.restricted_groups),
    ])
    setExAllowedUsers(au)
    setExRestrictedUsers(ru)
    setExAllowedGroups(ag)
    setExRestrictedGroups(rg)
  }

  async function saveExceptions(rule: PrivacyRuleSummary) {
    await updatePrivacy(rule.setting, rule.level, {
      allowed_users: exAllowedUsers.map((i) => i.value).join(','),
      restricted_users: exRestrictedUsers.map((i) => i.value).join(','),
      allowed_groups: exAllowedGroups.map((i) => i.value).join(','),
      restricted_groups: exRestrictedGroups.map((i) => i.value).join(','),
    })
    setExpandedRule(null)
  }

  async function readRecoveryEmail() {
    if (!recPassword) { setError('请输入当前两步验证密码以查看恢复邮箱'); return }
    setBusy(true); setError('')
    try {
      const res = await post<{ recovery_email_address?: string }>(`${path}/actions/recovery_read`, { values: { password: recPassword } })
      setRecReadEmail(res.recovery_email_address || '未设置')
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function changeRecoveryEmail(event: FormEvent) {
    event.preventDefault()
    if (!recPassword || !recNewEmail.trim()) { setError('请填写当前密码和新的恢复邮箱'); return }
    setBusy(true); setError('')
    try {
      await post(`${path}/actions/recovery_email`, {
        values: { password: recPassword, new_recovery_email_address: recNewEmail.trim() }, confirmed: true,
      })
      notify('已提交新恢复邮箱，请查收并输入邮箱验证码')
      await loadSummary()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function confirmRecoveryCode() {
    if (!recCode.trim()) { setError('请输入邮箱验证码'); return }
    setBusy(true); setError('')
    try {
      await post(`${path}/actions/recovery_confirm`, { values: { code: recCode.trim() } })
      setRecCode('')
      notify('恢复邮箱已验证')
      await loadSummary()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function resendRecoveryCode() {
    setBusy(true); setError('')
    try {
      await post(`${path}/actions/recovery_resend`, { values: {} })
      notify('已重发恢复邮箱验证码')
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function requestPasswordRecover() {
    setBusy(true); setError('')
    try {
      await post(`${path}/actions/recover_request`, { values: {}, confirmed: true })
      notify('已向恢复邮箱发送两步验证找回验证码')
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function verifyPasswordRecover() {
    if (!recoverCode.trim()) { setError('请输入恢复验证码'); return }
    setBusy(true); setError('')
    try {
      await post(`${path}/actions/recover_verify`, { values: { recovery_code: recoverCode.trim() } })
      setRecoverVerified(true)
      notify('验证码核对通过，请设置新密码')
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function completePasswordRecover(event: FormEvent) {
    event.preventDefault()
    if (!recoverCode.trim() || !recoverNewPwd) { setError('请填写验证码与新密码'); return }
    setBusy(true); setError('')
    try {
      await post(`${path}/actions/recover_password`, {
        values: { recovery_code: recoverCode.trim(), new_password: recoverNewPwd, new_hint: recoverNewHint.trim() },
        confirmed: true,
      })
      setRecoverCode(''); setRecoverNewPwd(''); setRecoverNewHint(''); setRecoverVerified(false); setRecoverySection('none')
      notify('两步验证密码已通过恢复码重置')
      await loadSummary()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault()
    if (!newPassword) { setError('请输入新的两步验证密码'); return }
    setSavingPassword(true)
    setError('')
    try {
      await post(`${path}/actions/password`, {
        values: {
          old_password: oldPassword,
          new_password: newPassword,
          new_hint: newHint.trim(),
          new_recovery_email_address: recoveryEmail.trim(),
        },
        confirmed: true,
      })
      setOldPassword('')
      setNewPassword('')
      setNewHint('')
      setRecoveryEmail('')
      notify('两步验证密码已更新')
      await loadSummary()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSavingPassword(false)
    }
  }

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
      notify(`已解除 ${site.domain_name} 的授权`)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return (
    <Modal title="隐私与安全" onClose={onClose} wide>
      <div className="native-tabs" role="tablist" aria-label="隐私与安全分类">
        <button type="button" role="tab" aria-selected={tab === 'privacy'} className={`native-tab${tab === 'privacy' ? ' active' : ''}`} onClick={() => setTab('privacy')}>
          <Shield size={15} />隐私权限
        </button>
        <button type="button" role="tab" aria-selected={tab === 'password'} className={`native-tab${tab === 'password' ? ' active' : ''}`} onClick={() => setTab('password')}>
          <KeyRound size={15} />两步验证
        </button>
        <button type="button" role="tab" aria-selected={tab === 'blocked'} className={`native-tab${tab === 'blocked' ? ' active' : ''}`} onClick={() => setTab('blocked')}>
          <Ban size={15} />黑名单
        </button>
        <button type="button" role="tab" aria-selected={tab === 'websites'} className={`native-tab${tab === 'websites' ? ' active' : ''}`} onClick={() => setTab('websites')}>
          <Globe size={15} />已授权网站
        </button>
      </div>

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
                  <div className="native-privacy-row">
                    <span className="native-privacy-name">{PRIVACY_NAMES[rule.setting] ?? rule.setting}</span>
                    <div className="preset-pills" role="radiogroup" aria-label={PRIVACY_NAMES[rule.setting] ?? rule.setting}>
                      {PRIVACY_LEVELS.map((level) => (
                        <button key={level} type="button" role="radio" aria-checked={rule.level === level}
                          className={`preset-pill compact-pill${rule.level === level ? ' active' : ''}`}
                          disabled={savingRule === rule.setting}
                          onClick={() => { if (rule.level !== level) void updatePrivacy(rule.setting, level) }}>
                          {level}
                        </button>
                      ))}
                      <button type="button" className={`preset-pill compact-pill${isExpanded || exCount ? ' active' : ''}`}
                        aria-expanded={isExpanded} onClick={() => void toggleExceptions(rule)}>
                        {exCount ? `例外 (${exCount})` : '例外'}
                      </button>
                    </div>
                  </div>
                  {isExpanded ? (
                    <div className="privacy-exceptions-box form">
                      <EntityPicker path={path} kind="users" label="始终允许的用户" value={exAllowedUsers} multiple disabled={savingRule === rule.setting} onChange={setExAllowedUsers} />
                      <EntityPicker path={path} kind="groups" label="始终允许的群组" value={exAllowedGroups} multiple disabled={savingRule === rule.setting} onChange={setExAllowedGroups} />
                      <EntityPicker path={path} kind="users" label="绝不允许的用户" value={exRestrictedUsers} multiple disabled={savingRule === rule.setting} onChange={setExRestrictedUsers} />
                      <EntityPicker path={path} kind="groups" label="绝不允许的群组" value={exRestrictedGroups} multiple disabled={savingRule === rule.setting} onChange={setExRestrictedGroups} />
                      <div className="modal-actions">
                        <button type="button" className="button secondary compact" onClick={() => setExpandedRule(null)}>收起</button>
                        <button type="button" className="button primary compact" disabled={savingRule === rule.setting}
                          onClick={() => void saveExceptions(rule)}>保存例外名单</button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )
      ) : tab === 'password' ? (
        <div className="form">
          <div className="native-subcard">
            <div className="native-status-row">
              <strong>两步验证状态</strong>
              <span className={`member-role-badge${summary?.password.has_password ? ' admin' : ''}`}>
                {summary?.password.has_password ? '已开启' : '未开启'}
              </span>
            </div>
            {summary?.password.password_hint ? <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>当前提示：{summary.password.password_hint}</p> : null}
            {summary?.password.email_pattern ? <p className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>恢复邮箱：{summary.password.email_pattern}</p> : null}
            <div className="preset-pills" style={{ marginTop: 10 }}>
              <button type="button" className={`preset-pill compact-pill${recoverySection === 'email' ? ' active' : ''}`}
                onClick={() => setRecoverySection((v) => v === 'email' ? 'none' : 'email')}>管理恢复邮箱</button>
              <button type="button" className={`preset-pill compact-pill${recoverySection === 'recover' ? ' active' : ''}`}
                onClick={() => setRecoverySection((v) => v === 'recover' ? 'none' : 'recover')}>通过恢复邮箱找回密码</button>
            </div>
          </div>

          {recoverySection === 'email' ? (
            <div className="native-subcard form">
              <strong>恢复邮箱管理</strong>
              <label>当前两步验证密码<input type="password" value={recPassword} autoComplete="current-password" disabled={busy}
                onChange={(event) => setRecPassword(event.target.value)} /></label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <button type="button" className="button secondary compact" disabled={busy} onClick={() => void readRecoveryEmail()}>查看当前恢复邮箱</button>
                {recReadEmail ? <small className="muted">当前邮箱：{recReadEmail}</small> : null}
              </div>
              <form className="native-inline-create" onSubmit={(event) => void changeRecoveryEmail(event)}>
                <input type="email" value={recNewEmail} placeholder="输入新的恢复邮箱…" disabled={busy}
                  onChange={(event) => setRecNewEmail(event.target.value)} />
                <button type="submit" className="button primary compact" disabled={busy}>更改邮箱</button>
              </form>
              <div className="native-inline-create">
                <input value={recCode} placeholder="输入恢复邮箱验证码…" disabled={busy} onChange={(event) => setRecCode(event.target.value)} />
                <button type="button" className="button secondary compact" disabled={busy} onClick={() => void confirmRecoveryCode()}>验证邮箱</button>
                <button type="button" className="button secondary compact" disabled={busy} onClick={() => void resendRecoveryCode()}>重发验证码</button>
              </div>
            </div>
          ) : recoverySection === 'recover' ? (
            <form className="native-subcard form" onSubmit={(event) => void completePasswordRecover(event)}>
              <strong>密码找回向导</strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="button secondary compact" disabled={busy} onClick={() => void requestPasswordRecover()}>1. 发送恢复验证码到邮箱</button>
              </div>
              <div className="native-inline-create">
                <input value={recoverCode} placeholder="2. 输入邮箱收到的恢复验证码…" disabled={busy}
                  onChange={(event) => setRecoverCode(event.target.value)} />
                <button type="button" className="button secondary compact" disabled={busy} onClick={() => void verifyPasswordRecover()}>核对验证码</button>
              </div>
              {recoverVerified ? <p className="muted" style={{ fontSize: 12, color: 'var(--green)' }}>验证码已核对通过。</p> : null}
              <div className="paired-fields">
                <label>3. 新密码<input type="password" value={recoverNewPwd} autoComplete="new-password" disabled={busy}
                  onChange={(event) => setRecoverNewPwd(event.target.value)} /></label>
                <label>新提示（可选）<input value={recoverNewHint} disabled={busy} onChange={(event) => setRecoverNewHint(event.target.value)} /></label>
              </div>
              <div className="modal-actions">
                <button type="submit" className="button primary compact" disabled={busy}>重置两步验证密码</button>
              </div>
            </form>
          ) : null}

          <form className="form" onSubmit={savePassword}>
            {summary?.password.has_password ? (
              <label>当前两步验证密码<input type="password" value={oldPassword} autoComplete="current-password" disabled={savingPassword}
                onChange={(event) => setOldPassword(event.target.value)} /></label>
            ) : null}
            <label>新密码<input type="password" value={newPassword} required autoComplete="new-password" disabled={savingPassword}
              onChange={(event) => setNewPassword(event.target.value)} /></label>
            <div className="paired-fields">
              <label>密码提示（可选）<input value={newHint} disabled={savingPassword} onChange={(event) => setNewHint(event.target.value)} /></label>
              <label>恢复邮箱（可选）<input type="email" value={recoveryEmail} disabled={savingPassword} onChange={(event) => setRecoveryEmail(event.target.value)} /></label>
            </div>
            <div className="modal-actions">
              <button type="submit" className="button primary" disabled={savingPassword}>
                {savingPassword ? '保存中…' : summary?.password.has_password ? '更新两步验证密码' : '开启两步验证'}
              </button>
            </div>
          </form>
        </div>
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
                    <button type="button" className="button text-danger compact" disabled={busy} onClick={() => void disconnectSite(site)}>
                      断开授权
                    </button>
                  </div>
                ))}
              </div>
            )}
        </div>
      )}
    </Modal>
  )
}

export function DevicesModal({
  path, onClose, notify,
}: {
  path: string; onClose: () => void; notify: Notify
}) {
  const [terminateTarget, setTerminateTarget] = useState<Choice | null>(null)
  const [confirmOthers, setConfirmOthers] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function terminateOne() {
    if (!terminateTarget) return
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/terminate`, { values: { session_id: terminateTarget.value }, confirmed: true })
      notify(`已结束设备「${terminateTarget.label}」会话`)
      setTerminateTarget(null)
      setRefreshKey((v) => v + 1)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function terminateOthers() {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/terminate_others`, { values: {}, confirmed: true })
      notify('已结束其他所有设备会话')
      setConfirmOthers(false)
      setRefreshKey((v) => v + 1)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function confirmDevice(choice: Choice) {
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/confirm_session`, { values: { session_id: choice.value }, confirmed: true })
      notify(`已确认登录设备「${choice.label}」`)
      setRefreshKey((v) => v + 1)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return (
    <Modal title="登录设备" onClose={onClose} wide>
      <div className="form">
        <Err message={error} />
        {terminateTarget ? (
          <div className="info-member-confirm">
            <span>确认下线设备「<strong>{terminateTarget.label}</strong>」？</span>
            <div>
              <button type="button" className="button danger compact" disabled={busy} onClick={() => void terminateOne()}>确认下线</button>
              <button type="button" className="button secondary compact" disabled={busy} onClick={() => setTerminateTarget(null)}>取消</button>
            </div>
          </div>
        ) : null}
        {confirmOthers ? (
          <div className="info-member-confirm">
            <span>确认下线除当前面板外的所有其他登录设备？</span>
            <div>
              <button type="button" className="button danger compact" disabled={busy} onClick={() => void terminateOthers()}>确认全部下线</button>
              <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirmOthers(false)}>取消</button>
            </div>
          </div>
        ) : null}
        <LoginDevices key={`${path}:${refreshKey}`} path={path}
          onConfirm={(choice) => void confirmDevice(choice)}
          onTerminate={(choice) => { setConfirmOthers(false); setTerminateTarget(choice) }} />
        <div className="modal-actions">
          {!confirmOthers ? (
            <button type="button" className="button text-danger" style={{ marginRight: 'auto' }} disabled={busy}
              onClick={() => { setTerminateTarget(null); setConfirmOthers(true) }}>
              结束其他所有设备会话
            </button>
          ) : null}
          <button type="button" className="button secondary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </Modal>
  )
}

export function ContactImportModal({
  path, onClose, notify,
}: {
  path: string; onClose: () => void; notify: Notify
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [matchedCount, setMatchedCount] = useState<number | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const entries = String(fields.get('entries') ?? '').trim()
    if (!entries) { setError('请先选择 vCard 文件或填写手机号与姓名'); return }
    setBusy(true)
    setError('')
    setMatchedCount(null)
    try {
      const res = await post<{ user_ids?: number[] }>(`${path}/actions/contact_import`, {
        values: { entries }, confirmed: true,
      })
      const count = (res.user_ids ?? []).filter(Boolean).length
      setMatchedCount(count)
      notify(`联系人导入完成，匹配 ${count} 位 Telegram 用户`)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return (
    <Modal title="批量导入联系人（vCard）" onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <ContactImport />
        <label className="check-line"><input type="checkbox" name="confirm" required />确认将以上联系人导入当前 Telegram 账号</label>
        <Err message={error} />
        {matchedCount !== null ? <div className="result">导入完成：已匹配 {matchedCount} 位 Telegram 联系人</div> : null}
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>关闭</button>
          <button type="submit" className="button primary" disabled={busy}>{busy ? '导入中…' : '开始导入'}</button>
        </div>
      </form>
    </Modal>
  )
}
