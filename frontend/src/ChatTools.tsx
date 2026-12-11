import { useEffect, useEffectEvent, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react'
import { ArrowUpRight, Check, Download, Globe2, ImagePlus, LoaderCircle, Radio } from 'lucide-react'
import { api, errorText, post, type Action, type ActionField, type Chat, type FormattedText, type InvoiceSource, type Message, type Notify, type Photo, type TdFile, type WebPage } from './api'
import { uploadAttachment } from './MediaTools'
import { ContactImport } from './ContactImport'
import { choiceEndpoint, EntityPicker, type Choice, type ChoiceKind } from './EntityPicker'
import { LoginDevices } from './LoginDevices'
import { MiniAppScanner } from './MiniAppScanner'
import { browserLink, Empty, Err, Modal } from './ui'

const PRIVACY_LABELS: Record<string, string> = {
  userPrivacySettingShowPhoneNumber: '手机号码', userPrivacySettingShowStatus: '最后上线时间',
  userPrivacySettingShowProfilePhoto: '头像', userPrivacySettingShowLinkInForwardedMessages: '转发消息来源',
  userPrivacySettingAllowChatInvites: '群组邀请', userPrivacySettingAllowCalls: '通话权限',
  userPrivacySettingAllowFindingByPhoneNumber: '手机号可搜索性',
  userPrivacySettingShowBio: '简介', userPrivacySettingShowBirthdate: '生日',
}

function ActionInput({ field, initial = field.default }: { field: ActionField; initial?: string | number | boolean | null }) {
  if (field.kind === 'boolean') return <label className="check-line"><input type="checkbox" name={field.name} defaultChecked={Boolean(initial)} />{field.label}</label>
  if (field.kind === 'select') return <label>{field.label}<select name={field.name} defaultValue={String(initial ?? '')}>
    {field.choices.map((choice) => <option key={choice} value={choice}>{PRIVACY_LABELS[choice] ?? choice}</option>)}</select></label>
  if (field.kind === 'textarea') return <label>{field.label}<textarea name={field.name} rows={3} defaultValue={String(initial ?? '')} required={!field.optional && initial === null} /></label>
  return <label>{field.label}<input name={field.name} type={field.kind === 'password' ? 'password' : 'text'}
    inputMode={field.kind === 'integer' || field.kind === 'int64' ? 'numeric' : undefined} autoComplete={field.kind === 'password' ? 'new-password' : 'off'}
    defaultValue={String(initial ?? '')} required={!field.optional && initial === null} /></label>
}

const ENTITY_FIELDS: Record<string, [ChoiceKind, string]> = {
  user_id: ['users', '用户'], user_ids: ['people', '群组成员'], bot_user_id: ['inline-bots', '内联机器人'],
  included_chat_ids: ['chats', '包含的对话'], chat_folder_id: ['folders', '聊天文件夹'],
  session_id: ['sessions', '登录设备'], website_id: ['websites', '授权网站'], forum_topic_id: ['topics', '群组话题'],
  message_id: ['messages', '消息'], story_id: ['stories', '故事'], story_ids: ['stories', '故事'],
  story_album_id: ['story-albums', '故事相册'], story_album_ids: ['story-albums', '故事相册'],
  restricted_users: ['users', '不允许的用户'], allowed_users: ['users', '允许的用户'],
  restricted_groups: ['groups', '不允许的群组'], allowed_groups: ['groups', '允许的群组'],
}
const USER_CONTEXT: Record<string, [ChoiceKind, string]> = {
  new_secret: ['people', '联系人'], delete_contact: ['contacts', '联系人'], unblock: ['blocked', '已屏蔽用户'],
  get_member: ['members', '群成员'], promote: ['members', '群成员'], ban_member: ['members', '群成员'],
  demote: ['admins', '管理员'], review_request: ['requests', '入群申请人'],
}
const LIST_ACTIONS: Record<string, [ChoiceKind, string]> = {
  contacts: ['contacts', '联系人'], blocked: ['blocked', '黑名单'],
  connected_websites: ['websites', '授权网站'], chat_admins: ['admins', '管理员'], join_requests: ['requests', '入群申请人'],
  forums: ['topics', '群组话题'], stories: ['stories', '故事'], story_albums: ['story-albums', '故事相册'],
}
const LIST_SHORTCUTS: Record<string, string[]> = {
  contacts: ['new_direct', 'new_secret', 'delete_contact'], blocked: ['unblock'],
  connected_websites: ['disconnect_website'], chat_admins: ['demote'], join_requests: ['review_request'],
  forums: ['rename_topic', 'close_topic', 'pin_topic', 'delete_topic'], stories: ['open_story', 'reaction_story'],
  story_albums: ['album_story_order'],
}

function entitySpec(action: string, field: string): [ChoiceKind, string] | undefined {
  if (action === 'public_chat' && field === 'username') return ['public', '公开对话']
  if (action === 'confirm_session' && field === 'session_id') return ['unconfirmed-sessions', '待确认设备']
  if (action === 'album_story_order' && field === 'story_ids') return ['album-stories', '相册内故事']
  return field === 'user_id' && USER_CONTEXT[action] ? USER_CONTEXT[action] : ENTITY_FIELDS[field]
}

type FolderDefaults = {
  name: { text: { text: string } }; include_groups?: boolean; include_channels?: boolean; included_chat_ids?: number[]
}
type InlineResult = {
  id: string; title?: string; description?: string; url?: string
  photo?: Photo
  thumbnail?: { file: TdFile }
  animation?: { thumbnail?: { file: TdFile } }
  video?: { thumbnail?: { file: TdFile } }
}
type InlineResults = { inline_query_id: string; results: InlineResult[]; next_offset?: string }
type ChoiceList = { items: Choice[]; next: number }

const DATA_LABELS: Record<string, string> = {
  first_name: '名字', last_name: '姓氏', usernames: '用户名', active_usernames: '可用用户名', bio: '简介',
  can_set_password: '可设置密码', has_password: '已设置密码', email_address_pattern: '邮箱',
  device_model: '设备', system_version: '系统版本', platform: '平台', application_name: '应用名', application_version: '应用版本',
  ip_address: 'IP 地址', location: '位置', is_current: '当前会话', sessions: '设备会话', members: '成员',
  text: '内容', title: '名称', description: '说明', stories: '故事', reactions: '回应', url: '网页',
  total_count: '总数',
  features: '功能', transactions: '流水', pricing: '价格', star_count: 'Stars', payment_options: '支付方式',
}

function Result({ value, onLink, depth = 0 }: { value: unknown; onLink: (url: string) => void; depth?: number }) {
  if (value === null || value === undefined) return <span className="muted">—</span>
  if (typeof value === 'boolean') return <span>{value ? '是' : '否'}</span>
  if (typeof value === 'number' || typeof value === 'string') {
    const text = String(value)
    return /^https?:\/\//i.test(text) ? <button className="text-link" type="button" onClick={() => onLink(text)}>{text}</button> : <span>{text}</span>
  }
  if (depth > 6) return <span className="muted">…</span>
  if (Array.isArray(value)) return value.length ? <ul className="result-list">{value.slice(0, 100).map((item, index) => <li key={index}><Result value={item} depth={depth + 1} onLink={onLink} /></li>)}</ul> : <span className="muted">暂无数据</span>
  const data = value as Record<string, unknown>
  const entries = Object.entries(data).filter(([key, item]) => !['@type', 'id', 'next_offset', 'next_from_message_id'].includes(key)
    && !/_ids?$/.test(key) && item !== null)
  if (data['@type'] === 'ok') return <span className="positive"><Check size={15} />操作完成</span>
  if (data['@type'] === 'importedContacts' && Array.isArray(data.user_ids)) {
    return <span>已匹配 {data.user_ids.filter(Boolean).length} 位 Telegram 联系人</span>
  }
  if (!entries.length) return <span className="muted">暂无数据</span>
  return <dl className="result-table">{entries.map(([key, item]) => <div key={key}><dt>{DATA_LABELS[key] ?? key}</dt>
    <dd><Result value={item} onLink={onLink} depth={depth + 1} /></dd></div>)}</dl>
}

export function AccountTools({ path, scope, chatId, topic, initialAction, onClose, onChat, onMini, onStory, onPurchase, onLink, onLogout, onScheduled }: {
  path: string; scope: 'account' | 'chat'; chatId: number | null; topic: number | null; initialAction?: string; onClose: () => void
  onChat: (chat: Chat) => void; onMini: () => void; onStory: () => void; onPurchase: () => void; onLink: (url: string) => void; onLogout: () => void
  onScheduled?: () => void
}) {
  const [actions, setActions] = useState<Action[]>([])
  const [selected, setSelected] = useState<Action | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<unknown>(null)
  const [logOut, setLogOut] = useState(false)
  const [choiceValues, setChoiceValues] = useState<Record<string, Choice[]>>({})
  const [folderDefaults, setFolderDefaults] = useState<FolderDefaults | null>(null)
  const [loadingFolder, setLoadingFolder] = useState(false)
  const [inline, setInline] = useState<InlineResults | null>(null)
  const [inlineText, setInlineText] = useState('')
  const [pageOffset, setPageOffset] = useState('')
  const [inviteFilter, setInviteFilter] = useState('')
  const folderId = choiceValues.chat_folder_id?.[0]?.value
  useEffect(() => {
    const controller = new AbortController()
    void api<{ items: Action[] }>(`${path}/actions`, { signal: controller.signal }).then(({ items }) =>
      {
        if (controller.signal.aborted) return
        const available = items.filter((item) => item.scope === scope &&
          !['pin_message', 'scheduled', 'pin_chat', 'archive', 'unarchive', 'mark_unread', 'send_inline'].includes(item.id))
        setActions(available)
        setSelected(available.find((item) => item.id === initialAction) ?? null)
      })
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)) })
    return () => controller.abort()
  }, [initialAction, path, scope])
  useEffect(() => {
    if (selected?.id !== 'folder_edit' || !folderId) return
    const controller = new AbortController()
    setLoadingFolder(true)
    setFolderDefaults(null)
    void api<FolderDefaults>(`${path}/actions/folder_info`, {
      method: 'POST', body: JSON.stringify({ values: { chat_folder_id: folderId } }), signal: controller.signal,
    }).then(async (data) => {
      const ids = data.included_chat_ids ?? []
      const choices = ids.length ? await api<ChoiceList>(choiceEndpoint(path, 'chats', { selected: ids }),
        { signal: controller.signal }) : { items: [] }
      if (controller.signal.aborted) return
      const labels = new Map(choices.items.map((item) => [item.value, item]))
      setChoiceValues((old) => ({ ...old, included_chat_ids: ids.map((id) => labels.get(String(id)) ??
        { value: String(id), label: '无法访问的对话', detail: '' }) }))
      setFolderDefaults(data)
    }).catch((failure) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoadingFolder(false) })
    return () => controller.abort()
  }, [folderId, path, selected?.id])

  function choose(action: Action) {
    setSelected(action)
    setChoiceValues({})
    setFolderDefaults(null)
    setLoadingFolder(false)
    setInline(null)
    setInlineText('')
    setPageOffset('')
    setInviteFilter('')
    setResult(null)
    setError('')
  }
  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected) return
    const fields = new FormData(event.currentTarget)
    const current = selected
    const list = LIST_ACTIONS[current.id]
    if (list) return
    for (const field of current.fields) {
      const spec = entitySpec(current.id, field.name)
      if (spec && !(current.id === 'stars' && field.name === 'user_id') && !field.optional && !choiceValues[field.name]?.length) {
        setError(`请选择${spec[1]}`)
        return
      }
    }
    const values = Object.fromEntries(selected.fields.map((field) => [
      field.name, field.kind === 'boolean' ? fields.has(field.name) : entitySpec(current.id, field.name)
        ? (choiceValues[field.name] ?? []).map((item) => item.value).join(',')
        : fields.get(field.name) ?? field.default,
    ]).filter(([name]) => !(current.id === 'stars' && name === 'user_id')))
    if ('offset' in values) values.offset = ''
    if (current.id === 'add_contact') {
      values.first_name ||= choiceValues.user_id?.[0]?.first_name || choiceValues.user_id?.[0]?.label || ''
      values.last_name ||= choiceValues.user_id?.[0]?.last_name || ''
    }
    setBusy(true)
    setError('')
    setResult(null)
    setInline(null)
    setPageOffset('')
    try {
      if (current.id === 'public_chat') {
        onChat(await api<Chat>(`${path}/chats/${values.username}`))
        return
      }
      const response = await post<Record<string, unknown>>(`${path}/actions/${selected.id}`, {
        values, chat_id: chatId, confirmed: fields.has('confirm'),
      })
      if (current.id === 'inline_query') {
        setInline(response as unknown as InlineResults)
        setInlineText(String(values.query ?? ''))
      } else if (response['@type'] === 'chat' && ['new_direct', 'new_secret', 'new_group', 'new_channel', 'join_invite'].includes(current.id)) {
        onChat(response as unknown as Chat)
      } else if ((current.id === 'new_group' || current.id === 'join_invite') && response.chat_id) {
        onChat(await api<Chat>(`${path}/chats/${response.chat_id}`))
      } else {
        setResult(response)
        setPageOffset(String(response.next_offset ?? ''))
      }
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  async function inlineAction(item?: InlineResult) {
    if (!inline || busy) return
    setBusy(true)
    setError('')
    try {
      if (item) {
        await post(`${path}/actions/send_inline`, { chat_id: chatId, forum_topic: topic,
          values: { query_id: inline.inline_query_id, result_id: item.id } })
        onClose()
      } else {
        const more = await post<InlineResults>(`${path}/actions/inline_query`, {
          chat_id: chatId, values: { bot_user_id: choiceValues.bot_user_id[0].value, query: inlineText, offset: inline.next_offset },
        })
        // Telegram assigns a separate query token to each result page.
        setInline(more)
      }
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  async function loadMore(form: HTMLFormElement) {
    if (!selected || !pageOffset || busy) return
    setBusy(true)
    setError('')
    try {
      const fields = new FormData(form)
      const response = await post<Record<string, unknown>>(`${path}/actions/${selected.id}`, {
        chat_id: chatId, values: { offset: pageOffset, query: fields.get('query') ?? '',
          story_id: choiceValues.story_id?.[0]?.value },
      })
      setResult(response)
      setPageOffset(String(response.next_offset ?? ''))
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  const list = selected ? LIST_ACTIONS[selected.id] : undefined
  const showingDevices = selected?.id === 'sessions'
  const terminateDevice = showingDevices ? actions.find((action) => action.id === 'terminate') : undefined
  const listChoice = choiceValues.list?.[0]
  const folderReady = selected?.id !== 'folder_edit' || Boolean(folderId && folderDefaults && !loadingFolder)
  return <Modal title={scope === 'account' ? 'Telegram 工具' : '对话工具'} onClose={onClose} wide>
    <div className="tool-shortcuts"><button className="button secondary compact" onClick={onMini}><Globe2 size={16} />打开小程序</button>
      <button className="button secondary compact" onClick={onStory}><ImagePlus size={16} />发布故事</button>
      {scope === 'chat' && onScheduled ? <button className="button secondary compact" onClick={onScheduled}>查看定时消息</button> : null}
      {scope === 'account' ? <button className="button secondary compact" onClick={onPurchase}>购买与赠礼</button> : null}
      {scope === 'account' ? <button className="button text-danger compact" onClick={() => setLogOut(true)}>退出 Telegram 会话</button> : null}</div>
    {logOut ? <div className="confirm-box"><p>此操作将结束此面板的 Telegram 授权。</p><button className="button danger compact" onClick={onLogout}>确认退出</button>
      <button className="button secondary compact" onClick={() => setLogOut(false)}>取消</button></div> : null}
    <div className={`tools-layout${showingDevices ? ' showing-devices' : ''}`}>
      <div className="tools-list">{actions.map((item) => <button key={item.id} type="button" disabled={busy}
        className={selected?.id === item.id ? 'selected' : ''} onClick={() => choose(item)}>{item.label}</button>)}</div>
      <div className="tool-detail">{showingDevices ? <LoginDevices key={path} path={path} onTerminate={terminateDevice ? (choice) => {
        choose(terminateDevice)
        setChoiceValues({ session_id: [choice] })
      } : undefined} /> : selected && list ? <div className="form" key={selected.id}>
        <h3>{selected.label}</h3>
        {selected.id === 'join_requests' ? <label>按邀请链接筛选<input type="url" value={inviteFilter}
          placeholder="所有邀请链接" onChange={(event) => { setInviteFilter(event.target.value); setChoiceValues({}) }} /></label> : null}
        <EntityPicker path={path} kind={list[0]} label={list[1]} chatId={chatId} value={choiceValues.list ?? []}
          inviteLink={inviteFilter.trim()}
          onChange={(items) => setChoiceValues({ list: items })} initialOpen />
        {listChoice ? <div className="tool-shortcuts">{actions.filter((action) => LIST_SHORTCUTS[selected.id]?.includes(action.id))
          .map((action) =>
            <button type="button" key={action.id} className="button secondary compact" onClick={() => {
              choose(action)
              const field = action.fields.find((candidate) => entitySpec(action.id, candidate.name))
              if (field) setChoiceValues({ [field.name]: [listChoice] })
            }}>{action.label}</button>)}</div> : null}
      </div> : selected ? <form className="form" key={selected.id} onSubmit={run}>
        <h3>{selected.label}</h3>
        {selected.id === 'contact_import' ? <ContactImport /> : selected.fields.map((field) => {
          if (field.name === 'offset' || (selected.id === 'stars' && field.name === 'user_id')) return null
          if (!folderReady && field.name !== 'chat_folder_id') return null
          const spec = entitySpec(selected.id, field.name)
          if (spec) return <EntityPicker key={field.name === 'story_ids' && selected.id === 'album_story_order'
            ? `${field.name}:${choiceValues.story_album_id?.[0]?.value}` : field.name}
            path={path} kind={spec[0]} label={spec[1]} chatId={selected.scope === 'chat' ? chatId : null} topic={topic}
            album={choiceValues.story_album_id?.[0]?.value} value={choiceValues[field.name] ?? []}
            initialOpen={selected.id === 'public_chat'} excludeCurrent={selected.id === 'terminate'}
            multiple={field.kind === 'integers'} ordered={['story_album_order', 'album_story_order'].includes(selected.id)}
            disabled={busy || (spec[0] === 'album-stories' && !choiceValues.story_album_id?.length)}
            onChange={(items) => {
              setResult(null)
              setInline(null)
              setPageOffset('')
              setChoiceValues((old) => ({ ...old, [field.name]: items, ...(field.name === 'story_album_id' ? { story_ids: [] } : {}) }))
            }} />
          const contact = selected.id === 'add_contact' ? choiceValues.user_id?.[0] : undefined
          const prefilled = field.name === 'name' ? folderDefaults?.name.text.text
            : field.name === 'include_groups' ? folderDefaults?.include_groups
            : field.name === 'include_channels' ? folderDefaults?.include_channels : undefined
          const name = field.name === 'first_name' ? contact?.first_name || contact?.label
            : field.name === 'last_name' ? contact?.last_name : undefined
          return <ActionInput key={`${field.name}:${folderDefaults ? folderId : ''}:${name === undefined ? '' : contact?.value}`}
            field={field} initial={prefilled ?? name} />
        })}
        {loadingFolder ? <p className="muted">正在读取文件夹…</p> : null}
        {selected.confirm ? <label className="check-line"><input type="checkbox" name="confirm" required />确认执行</label> : null}
        <button className="button primary" disabled={busy || !folderReady}>{busy ? '处理中…'
          : selected.id === 'inline_query' ? '查找结果' : selected.id === 'public_chat' ? '打开对话' : selected.label}</button>
        <Err message={error} />{result !== null ? <div className="result">
          {selected.id === 'open_story' && isStory(result)
            ? <OpenStory path={path} story={result} /> : <Result value={result} onLink={onLink} />}
        </div> : null}
        {pageOffset ? <button type="button" className="button secondary compact" disabled={busy}
          onClick={(event) => { if (event.currentTarget.form) void loadMore(event.currentTarget.form) }}>下一页</button> : null}
        {inline ? <div className="entity-options">
          {inline.results.length ? inline.results.map((item) => {
            const file = item.thumbnail?.file ?? item.animation?.thumbnail?.file ?? item.video?.thumbnail?.file ?? item.photo?.sizes[0]?.photo
            return <button className="inline-result-choice" key={item.id} type="button" disabled={busy}
              onClick={() => void inlineAction(item)}>
              {file ? <img src={`/api${path}/files/${file.id}?inline=true`} alt="" loading="lazy" /> : null}
              <span>{item.title || item.description || item.url || '发送此媒体结果'}
                {item.title && item.description ? <small>{item.description}</small> : null}</span>
            </button>
          })
            : <p className="muted">机器人未返回可发送的结果</p>}
          {inline.next_offset ? <button type="button" disabled={busy} onClick={() => void inlineAction()}>下一页</button> : null}
        </div> : null}
      </form> : <Empty title="选择一个操作" />}</div>
    </div>
  </Modal>
}

type StoryRecord = { id: number; poster_chat_id: number; caption?: FormattedText; content: { photo?: Photo; video?: { video: TdFile } } }

function isStory(value: unknown): value is StoryRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return record['@type'] === 'story' && typeof record.id === 'number' && typeof record.poster_chat_id === 'number'
    && !!record.content && typeof record.content === 'object'
}

function OpenStory({ path, story }: { path: string; story: StoryRecord }) {
  const { id, poster_chat_id } = story
  const [active, setActive] = useState(false)
  const [error, setError] = useState('')
  const endpoint = `${path}/stories/${poster_chat_id}/${id}`
  useEffect(() => {
    if (!active) return
    return () => { void post(`${endpoint}/close`).catch(() => undefined) }
  }, [active, endpoint])
  const file = story.content.video?.video ?? story.content.photo?.sizes.at(-1)?.photo
  if (!active) return <><button className="button secondary" type="button" onClick={() => {
    void post(`${endpoint}/open`).then(() => setActive(true)).catch((error: unknown) => setError(errorText(error)))
  }}>播放故事</button><Err message={error} /></>
  return <>
    {file ? story.content.video ? <video className="message-video" src={`/api${path}/files/${file.id}?inline=true`} controls autoPlay />
      : <img className="message-image" src={`/api${path}/files/${file.id}?inline=true`} alt="Telegram 故事图片" /> : null}
    {story.caption?.text ? <p>{story.caption.text}</p> : null}
  </>
}

export function MiniAppForm({ path, chatId, onOpen, onClose, onLink }: {
  path: string; chatId: number | null; onOpen: (page: WebPage) => void; onClose: () => void
  onLink: (link: string, allowWrite: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [bot, setBot] = useState<Choice[]>([])
  const [link, setLink] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (link.trim()) { onLink(link.trim(), new FormData(event.currentTarget).has('write_access')); return }
    if (!bot[0]) { setError('请选择机器人'); return }
    setBusy(true)
    try {
      onOpen(await post<WebPage>(`${path}/mini-app`, { bot_user_id: Number(bot[0].value), chat_id: chatId ?? 0 }))
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="打开 Telegram 小程序" onClose={onClose}>
    <form className="form" onSubmit={submit}>
      <EntityPicker path={path} kind="bots" label="机器人" value={bot} onChange={(next) => { setBot(next); setLink('') }} disabled={busy} />
      <label>小程序链接<input value={link} placeholder="可粘贴 t.me 小程序链接" onChange={(event) => {
        setLink(event.target.value)
        if (event.target.value) setBot([])
      }} /></label>
      {link.trim() ? <label className="check-line"><input name="write_access" type="checkbox" />允许机器人向此账号发消息</label> : null}
      <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy}><Globe2 size={16} />{busy ? '连接中…' : '通过 Resin 打开'}</button></div>
    </form>
  </Modal>
}

export function StoryForm({ path, onClose, onPosted }: { path: string; onClose: () => void; onPosted: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submission = useRef({ operation: crypto.randomUUID(), upload: crypto.randomUUID(), music: crypto.randomUUID() })
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const file = data.get('file')
    const music = data.get('music')
    if (!(file instanceof File) || !file.size) { setError('请选择故事媒体'); return }
    setBusy(true)
    setError('')
    try {
      const { operation, upload: id, music: soundtrack } = submission.current
      const musicId = music instanceof File && music.size ? soundtrack : null
      await uploadAttachment(path, id, file, () => undefined)
      if (music instanceof File && musicId) await uploadAttachment(path, musicId, music, () => undefined)
      const video = file.type.startsWith('video/')
      const duration = video ? await videoDuration(file) : 0
      await post(`${path}/stories`, {
        upload_id: id, caption: data.get('caption'), kind: file.type.startsWith('video/') ? 'video' : 'photo',
        audience: data.get('audience'), duration, music_upload_id: musicId, protect: data.has('protect'), operation_id: operation,
      })
      onPosted()
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="发布故事" onClose={onClose}>
    <form className="form" onSubmit={submit} onChange={() => { submission.current.operation = crypto.randomUUID() }}>
      <label>图片或视频<input type="file" name="file" accept="image/*,video/*" required disabled={busy}
        onChange={() => { submission.current.upload = crypto.randomUUID() }} /></label>
      <label>配乐（可选）<input type="file" name="music" accept="audio/*" disabled={busy}
        onChange={() => { submission.current.music = crypto.randomUUID() }} /></label>
      <label>说明<textarea name="caption" rows={3} maxLength={1024} disabled={busy} /></label>
      <label>可见范围<select name="audience" defaultValue="contacts" disabled={busy}><option value="contacts">联系人</option>
        <option value="close_friends">亲密好友</option><option value="everyone">所有人</option></select></label>
      <label className="check-line"><input name="protect" type="checkbox" disabled={busy} />限制故事转发</label>
      <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy}><ImagePlus size={16} />{busy ? '发布中…' : '发布故事'}</button></div>
    </form>
  </Modal>
}

function videoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    const uri = URL.createObjectURL(file)
    video.preload = 'metadata'
    video.onloadedmetadata = () => { URL.revokeObjectURL(uri); resolve(video.duration) }
    video.onerror = () => { URL.revokeObjectURL(uri); reject(new Error('无法读取视频时长')) }
    video.src = uri
  })
}

export function PollForm({ path, topic, onClose, onSent }: {
  path: string; topic: number | null; onClose: () => void; onSent: (message: Message) => void
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [quiz, setQuiz] = useState(false)
  const operation = useRef<string | null>(null)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const options = String(data.get('options') ?? '').split('\n').map((item) => item.trim()).filter(Boolean)
    if (options.length < 2 || options.length > 12) { setError('请填写 2 至 12 个选项'); return }
    const correct = quiz ? Number(data.get('correct')) - 1 : null
    if (correct !== null && (!Number.isInteger(correct) || correct < 0 || correct >= options.length)) { setError('正确选项序号超出范围'); return }
    setBusy(true)
    setError('')
    try {
      const result = await post<{ message: Message }>(`${path}/poll`, {
        question: data.get('question'), options, anonymous: data.has('anonymous'), multiple: !quiz && data.has('multiple'),
        operation_id: operation.current ??= crypto.randomUUID(), forum_topic: topic, correct_option: correct,
        explanation: String(data.get('explanation') ?? ''), shuffle: data.has('shuffle'), hide_results: !quiz && data.has('hide_results'),
      })
      onSent(result.message)
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="创建投票" onClose={() => { if (!busy) onClose() }}><form className="form" onSubmit={submit} onChange={() => { operation.current = null }}>
    <label>问题<input name="question" required autoFocus maxLength={255} disabled={busy} /></label>
    <label>选项<textarea name="options" required rows={4} placeholder="每行一个选项" disabled={busy} /></label>
    <label>投票类型<select value={quiz ? 'quiz' : 'regular'} disabled={busy} onChange={(event) => setQuiz(event.target.value === 'quiz')}>
      <option value="regular">普通投票</option><option value="quiz">测验</option>
    </select></label>
    {quiz ? <>
      <label>正确选项序号<input name="correct" type="number" min="1" max="12" required disabled={busy} /></label>
      <label>答案解析<textarea name="explanation" rows={2} maxLength={200} disabled={busy} /></label>
    </> : <>
      <label className="check-line"><input name="multiple" type="checkbox" disabled={busy} />允许多选</label>
      <label className="check-line"><input name="hide_results" type="checkbox" disabled={busy} />结束后公布结果</label>
    </>}
    <label className="check-line"><input name="anonymous" type="checkbox" defaultChecked disabled={busy} />匿名投票</label>
    <label className="check-line"><input name="shuffle" type="checkbox" disabled={busy} />随机排列选项</label>
    <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy}>发送投票</button></div>
  </form></Modal>
}

type WebButton = 'back_button' | 'settings_button' | 'secondary_button' | 'main_button'
const webButtonLabels: Record<WebButton, string> = { back_button: '返回', settings_button: '小程序设置', secondary_button: '次要操作', main_button: '继续' }
const popupLabels: Record<string, string> = { ok: '确认', cancel: '取消', close: '关闭' }
type WebPopup = { id: string; title?: string; message?: string; buttons: { id: string; role: string; text: string }[] }
type DeviceRequest = { id: string; kind: 'clipboard' | 'location' | 'write_access' | 'phone' }
const devicePrompts: Record<DeviceRequest['kind'], string> = {
  clipboard: '小程序请求读取此浏览器的剪贴板文本。', location: '小程序请求获取此设备的位置。',
  write_access: '小程序所属机器人请求向当前 Telegram 账号发送消息。', phone: '小程序请求把当前 Telegram 账号的手机号作为联系人名片发给所属机器人。',
}
type BrowserNotice = { type: string; data?: string; id?: string; name?: string; url?: string; path?: string; slug?: string;
  message?: string; visible?: boolean; enabled?: boolean; text?: string; kind?: string; payment_id?: string;
  title?: string; hostname?: string; buttons?: WebPopup['buttons'] }

export function BrowserWindow({ page, path, onClose, onInvoice, onNavigate, notify }: {
  page: WebPage; path: string; onClose: () => void; onInvoice: (slug: string) => void; onNavigate: (url: string) => Promise<void>; notify: Notify
}) {
  const [frame, setFrame] = useState('')
  const [error, setError] = useState('')
  const [down, setDown] = useState<{ id: string; name: string } | null>(null)
  const [link, setLink] = useState<{ url: string; telegram: boolean } | null>(null)
  const [linked, setLinked] = useState<string | null>(null)
  const [scanner, setScanner] = useState<{ id: string; label: string } | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [askClose, setAskClose] = useState(false)
  const [closePrompt, setClosePrompt] = useState(false)
  const [text, setText] = useState('')
  const [buttons, setButtons] = useState<Partial<Record<WebButton, { label: string; enabled: boolean }>>>({})
  const [dialog, setDialog] = useState<BrowserNotice | null>(null)
  const [popup, setPopup] = useState<WebPopup | null>(null)
  const [deviceRequests, setDeviceRequests] = useState<DeviceRequest[]>([])
  const [paymentReady, setPaymentReady] = useState(false)
  const [webData, setWebData] = useState<string | null>(null)
  const [status, setStatus] = useState(page.status)
  const [position, setPosition] = useState<number | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const base = `${path}/web/${page.id}`
  const receive = useEffectEvent((message: BrowserNotice) => {
    if (message.type === 'frame' && message.data) setFrame(message.data)
    if (message.type === 'error') setError(message.message ?? '网页连接失败')
    if (message.type === 'close') close()
    if (message.type === 'download' && message.id) setDown({ id: message.id, name: message.name ?? '网页文件' })
    if (message.type === 'open_link' && message.url) setLink({ url: message.url, telegram: false })
    if (message.type === 'open_telegram' && message.path) setLink({ url: `https://t.me${message.path}`, telegram: true })
    if (message.type === 'external_view') setLinked(message.visible ? message.hostname || '第三方网页' : null)
    if (message.type === 'closing_behavior') setAskClose(message.enabled === true)
    if (message.type === 'fullscreen_request') resize(message.visible === true)
    if (message.type === 'qr_scan' && message.id) setScanner({ id: message.id, label: message.text || '' })
    if (message.type === 'qr_scan_closed') setScanner(null)
    if (Object.hasOwn(webButtonLabels, message.type)) {
      const name = message.type as WebButton
      setButtons((prior) => ({ ...prior, [name]: message.visible ? {
        label: message.text || webButtonLabels[name], enabled: !!message.enabled,
      } : undefined }))
    }
    if (message.type === 'web_controls_reset') {
      setButtons({}); setPopup(null); setDeviceRequests([]); setScanner(null); setFullscreen(false); setAskClose(false); setClosePrompt(false)
    }
    if (message.type === 'device_reset') setDeviceRequests([])
    if (message.type === 'web_popup' && message.id && message.buttons) {
      setPopup({ id: message.id, title: message.title, message: message.message, buttons: message.buttons })
    }
    if (message.type === 'device_request' && message.id && message.kind === 'location_status') {
      const id = message.id
      const available = window.isSecureContext && Boolean(navigator.geolocation)
      const answer = (state: PermissionState) => send({ type: 'device_reply', id, available,
        requested: state !== 'prompt', granted: state === 'granted' })
      if (available && navigator.permissions) void navigator.permissions.query({ name: 'geolocation' })
        .then(({ state }) => answer(state)).catch(() => answer('prompt'))
      else answer('prompt')
    }
    if (message.type === 'device_request' && message.id && message.kind && Object.hasOwn(devicePrompts, message.kind)) {
      const request: DeviceRequest = { id: message.id, kind: message.kind as DeviceRequest['kind'] }
      setDeviceRequests((prior) => [...prior, request])
    }
    if (message.type === 'dialog') setDialog(message)
    if (message.type === 'invoice' && message.slug) onInvoice(message.slug)
    if (message.type === 'web_app_data' && typeof message.data === 'string') setWebData(message.data)
    if (message.type === 'payment_ready') { setPaymentReady(true); notify('付款方式已提交，可返回账单确认。') }
  })
  useEffect(() => {
    if (status !== 'queued') return
    const controller = new AbortController()
    async function poll() {
      try {
        const result = await api<{ status: 'queued' | 'ready' | 'blocked'; position: number | null; reason?: string }>(base, { signal: controller.signal })
        if (result.status === 'blocked') {
          window.clearInterval(timer)
          setError(result.reason || '网页连接条件尚未满足')
        } else {
          setPosition(result.position)
          setStatus(result.status)
        }
      } catch (error) {
        if (!controller.signal.aborted) { setError(errorText(error)); window.clearInterval(timer) }
      }
    }
    const timer = window.setInterval(() => void poll(), 1700)
    void poll()
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [base, status])
  useEffect(() => {
    if (status !== 'ready') return
    let disposed = false
    let socket: WebSocket | undefined
    const timer = window.setTimeout(() => {
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(`${protocol}//${location.host}/api${base}/stream`)
      socketRef.current = socket
      socket.onmessage = (event) => { if (!disposed) receive(JSON.parse(String(event.data)) as BrowserNotice) }
      socket.onerror = () => { if (!disposed) setError('无法连接隔离浏览器') }
      socket.onclose = () => { if (!disposed) setError((prior) => prior || '隔离浏览器连接已关闭') }
    }, 0)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      socket?.close()
      socketRef.current = null
    }
  }, [base, status])
  function close() {
    void api(base, { method: 'DELETE' }).catch(() => undefined)
    onClose()
  }
  function requestClose() {
    if (linked) send({ type: 'resume_mini' })
    else if (askClose) setClosePrompt(true)
    else close()
  }
  function send(data: Record<string, unknown>) {
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify(data))
  }
  function resize(active: boolean) {
    setFullscreen(active)
    requestAnimationFrame(() => send({ type: 'fullscreen_changed', active }))
  }
  function respondToDevice(request: DeviceRequest, accepted: boolean) {
    setDeviceRequests((prior) => prior.filter((candidate) => candidate.id !== request.id))
    const reply = (data: Record<string, unknown> = {}) => send({ type: 'device_reply', id: request.id, ...data })
    if (!accepted) { reply(); return }
    if (request.kind === 'write_access' || request.kind === 'phone') reply({ accepted: true })
    else if (request.kind === 'clipboard' && navigator.clipboard) {
      void navigator.clipboard.readText().then((value) => reply({ text: value.slice(0, 2000) })).catch(() => reply())
    } else if (request.kind === 'location' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(({ coords }) => reply({ latitude: coords.latitude, longitude: coords.longitude,
        horizontal_accuracy: coords.accuracy, altitude: coords.altitude, vertical_accuracy: coords.altitudeAccuracy,
        course: coords.heading, speed: coords.speed }), () => reply(), { timeout: 10000 })
    } else reply()
  }
  function point(event: MouseEvent<HTMLImageElement> | WheelEvent<HTMLImageElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    return { x: (event.clientX - box.left) * 1056 / box.width, y: (event.clientY - box.top) * 720 / box.height }
  }
  function keyboard(event: KeyboardEvent<HTMLImageElement>) {
    if (event.key === 'Tab' && event.altKey) return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      send({ type: 'key', key: 'Control+a' })
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      send({ type: 'text', text: event.key })
    } else if (['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      send({ type: 'key', key: event.shiftKey && event.key === 'Tab' ? 'Shift+Tab' : event.key })
    }
  }
  return <Modal title="隔离浏览器" description={linked || page.hostname} onClose={requestClose} wide fullscreen={fullscreen && !linked}>
    <div className="browser-screen">{frame ? <img alt="远程网页画面" tabIndex={0}
      src={`data:image/jpeg;base64,${frame}`} onClick={(event) => { event.currentTarget.focus(); send({ type: 'click', ...point(event) }) }}
      onWheel={(event) => send({ type: 'scroll', ...point(event), dy: event.deltaY })} onKeyDown={keyboard} />
      : <div className="boot"><LoaderCircle size={22} />{status === 'queued' ? `正在排队${position ? ` · 第 ${position} 位` : ''}` : '等待隔离浏览器画面…'}</div>}</div>
    <Err message={error} />
    {closePrompt ? <div className="confirm-box"><p>确认关闭这个小程序？</p>
      <button className="button primary compact" onClick={close}>关闭小程序</button>
      <button className="button secondary compact" onClick={() => setClosePrompt(false)}>继续使用</button></div> : null}
    {down ? <a className="button secondary compact" href={`/api${base}/files/${down.id}`}><Download size={16} />{down.name}</a> : null}
    {link ? <div className="confirm-box"><span className="external-url">{link.url}</span><button className="button secondary compact" onClick={() => {
      if (page.kind === 'payment' || (page.kind === 'mini' && !link.telegram)) send({ type: 'navigate', url: link.url })
      else void onNavigate(link.url)
      setLink(null)
    }}><ArrowUpRight size={16} />在面板中打开</button>
      {browserLink(link.url) ? <a className="button secondary compact" href={browserLink(link.url)!} target="_blank"
        rel="noopener noreferrer" onClick={() => setLink(null)}>在本机浏览器打开</a> : null}
      <button className="button secondary compact" onClick={() => setLink(null)}>取消</button></div> : null}
    {dialog ? <div className="confirm-box"><p>{dialog.message}</p><button className="button primary compact" onClick={() => {
      send({ type: 'dialog', accept: true, text }); setDialog(null)
    }}>确认</button><button className="button secondary compact" onClick={() => { send({ type: 'dialog', accept: false }); setDialog(null) }}>取消</button></div> : null}
    {popup ? <div className="confirm-box" role="group" aria-label={popup.title || '小程序弹窗'}>
      <p>{popup.title ? <strong>{popup.title}<br /></strong> : null}{popup.message}</p>
      {popup.buttons.map((button, index) => <button className={`button compact ${button.role === 'destructive' ? 'danger' : 'secondary'}`}
        key={`${button.id}-${index}`} onClick={() => { send({ type: 'web_popup', id: popup.id, button_id: button.id }); setPopup(null) }}>
        {popupLabels[button.role] || button.text}</button>)}
      <button className="icon-button" aria-label="关闭小程序弹窗" onClick={() => { send({ type: 'web_popup', id: popup.id }); setPopup(null) }}>×</button>
    </div> : null}
    {!linked && scanner ? <MiniAppScanner key={scanner.id} label={scanner.label} onResult={(data) => send({ type: 'qr_scan_result', id: scanner.id, data })}
      onClose={() => { send({ type: 'qr_scan_closed', id: scanner.id }); setScanner(null) }} /> : null}
    {!linked && deviceRequests.slice(0, 1).map((request) => <div className="confirm-box" key={request.id}>
      <p>{devicePrompts[request.kind]}</p>
      <button className="button primary compact" onClick={() => respondToDevice(request, true)}>{request.kind === 'write_access' ? '允许消息' : request.kind === 'phone' ? '分享手机号' : '允许一次'}</button>
      <button className="button secondary compact" onClick={() => respondToDevice(request, false)}>拒绝</button>
    </div>)}
    {webData !== null ? <div className="confirm-box"><p>小程序请求向机器人提交数据。</p>
      <button className="button primary compact" onClick={() => {
        void post(`${base}/data`, { data: webData }).then(() => { notify('数据已提交给机器人'); onClose() })
          .catch((error: unknown) => setError(errorText(error)))
      }}>提交数据</button><button className="button secondary compact" onClick={() => setWebData(null)}>取消</button></div> : null}
    <div className="browser-controls"><form className="search-field" onSubmit={(event) => { event.preventDefault(); send({ type: 'text', text }); setText('') }}>
      <input aria-label="向网页输入文字" placeholder="向当前网页输入文字" value={text} onChange={(event) => setText(event.target.value)} />
      <button className="button secondary compact" type="submit" disabled={!text}>输入</button></form>
      {linked ? <button className="button secondary compact" onClick={() => send({ type: 'resume_mini' })}>返回小程序</button> : null}
      {fullscreen && !linked ? <button className="button secondary compact" onClick={() => resize(false)}>退出全屏</button> : null}
      {!linked && (Object.keys(webButtonLabels) as WebButton[]).map((name) => {
        const button = buttons[name]
        return button ? <button key={name} className={`button compact ${name === 'main_button' ? 'primary' : 'secondary'}`}
          disabled={!button.enabled} onClick={() => send({ type: name })}>{button.label}</button> : null
      })}
      {paymentReady ? <button className="button primary compact" onClick={close}>返回账单</button> : null}
    </div>
  </Modal>
}

type Payment = { id: string; pending: boolean; form: {
  type: {
    '@type': string; star_count?: number; pricing?: { star_count: number }
    payment_provider?: { '@type': string }; saved_credentials?: { id: string; title: string }[]
    invoice?: { currency: string; price_parts: { label: string; amount: number }[]; need_name?: boolean; need_email_address?: boolean; need_phone_number?: boolean; need_shipping_address?: boolean }
  }
  product_info?: { title: string }
} }
type ShippingOption = { id: string; title: string }

export function InvoiceWindow({ path, source, onClose, onWeb, notify }: {
  path: string; source: InvoiceSource; onClose: () => void; onWeb: (page: WebPage) => void; notify: Notify
}) {
  const [payment, setPayment] = useState<Payment | null>(null)
  const [options, setOptions] = useState<ShippingOption[]>([])
  const [option, setOption] = useState('')
  const [saved, setSaved] = useState('')
  const [orderReady, setOrderReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [verification, setVerification] = useState(false)
  const operation = useRef(crypto.randomUUID())
  const { chat_id, message_id, slug, purchase } = source
  useEffect(() => {
    const controller = new AbortController()
    void api<Payment>(`${path}/invoices`, {
      method: 'POST', body: JSON.stringify({ chat_id, message_id, slug, purchase }), signal: controller.signal,
    }).then(setPayment).catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)) })
    return () => controller.abort()
  }, [chat_id, message_id, path, slug, purchase])
  const method = payment?.form.type
  const info = method?.invoice
  const orderNeeded = !!(info?.need_name || info?.need_email_address || info?.need_phone_number || info?.need_shipping_address)
  const base = payment ? `${path}/invoices/${payment.id}` : ''
  async function validateOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setError('')
    try {
      const address = info?.need_shipping_address ? Object.fromEntries(['country_code', 'state', 'city', 'street_line1', 'street_line2', 'postal_code'].map((field) => [field, data.get(field) ?? ''])) : null
      const result = await post<{ shipping_options?: ShippingOption[] }>(`${base}/order`, {
        name: data.get('name') ?? '', email_address: data.get('email_address') ?? '', phone_number: data.get('phone_number') ?? '', shipping_address: address,
      })
      setOptions(result.shipping_options ?? [])
      setOrderReady(true)
    } catch (error) { setError(errorText(error)) }
  }
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const result = await post<{ success: boolean; verification_required: boolean }>(`${base}/submit`, {
        operation_id: operation.current, confirmed: true, shipping_option_id: option, saved_credentials_id: saved || null,
      })
      setSubmitted(true)
      setVerification(result.verification_required)
      notify(result.success ? 'Telegram 已确认付款' : '付款已提交，请完成验证或查询账单。')
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  async function showPage(entry: string) {
    try { onWeb(await post<WebPage>(`${base}/${entry}`)) }
    catch (error) { setError(errorText(error)) }
  }
  return <Modal title="Telegram 账单" description={payment?.form.product_info?.title} onClose={onClose}>
    {!payment ? error ? null : <div className="boot">正在获取账单…</div> : <>
      <div className="invoice-amount">
        <Radio size={18} />
        {method?.star_count ?? method?.pricing?.star_count ? `${method.star_count ?? method.pricing?.star_count} Stars` : info?.price_parts.map((part) =>
          <div key={part.label}>{part.label} · {part.amount} {info.currency} 最小货币单位</div>)}
      </div>
      {orderNeeded && !orderReady ? <form className="form" onSubmit={validateOrder}>
        {info?.need_name ? <label>收件人<input name="name" required /></label> : null}
        {info?.need_email_address ? <label>邮箱<input name="email_address" type="email" required /></label> : null}
        {info?.need_phone_number ? <label>联系电话<input name="phone_number" type="tel" required /></label> : null}
        {info?.need_shipping_address ? <div className="form-two">{[['country_code', '国家代码'], ['state', '州或省'], ['city', '城市'], ['street_line1', '街道'],
          ['street_line2', '补充地址'], ['postal_code', '邮编']].map(([field, label]) => <label key={field}>{label}<input name={field} required={!['state', 'street_line2'].includes(field)} /></label>)}</div> : null}
        <button className="button secondary" type="submit">验证订单资料</button>
      </form> : null}
      {options.length ? <label className="form-label">配送方式<select value={option} onChange={(event) => setOption(event.target.value)}>
        <option value="">请选择</option>{options.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label> : null}
      {method?.saved_credentials?.length ? <label className="form-label">付款方式<select value={saved} onChange={(event) => setSaved(event.target.value)}>
        <option value="">新付款方式</option>{method.saved_credentials.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label> : null}
      <div className="modal-actions">
        {method?.payment_provider?.['@type'] === 'paymentProviderOther' && !submitted ? <button className="button secondary" onClick={() => void showPage('provider')}>打开提供方页面</button> : null}
        {verification ? <button className="button secondary" onClick={() => void showPage('verify')}>完成付款验证</button> : null}
        <button className="button secondary" onClick={() => void api<{ confirmed: boolean }>(`${base}/status`).then((status) =>
          notify(status.confirmed ? 'Telegram 已确认付款' : '账单暂未返回确认，请核对 Stars 流水。')).catch((error: unknown) => setError(errorText(error)))}>查询状态</button>
        <button className="button primary" disabled={busy || submitted || payment.pending || (orderNeeded && !orderReady) || (!!options.length && !option)}
          onClick={() => void submit()}>{busy ? '提交中…' : submitted ? '已提交' : payment.pending ? '待核对' : '确认付款'}</button>
      </div>
    </>}
    <Err message={error} />
  </Modal>
}
