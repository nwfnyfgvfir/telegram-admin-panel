import { useCallback, useDeferredValue, useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react'
import { Archive, ArrowLeft, ArrowUpRight, ChartNoAxesColumn, Clock3, Ellipsis, Globe2, ImagePlus, MessageCircle, Paperclip, Plus, Search, Send, Settings2, X } from 'lucide-react'
import { api, errorText, patch, post, type Account, type Chat, type Content, type InvoiceSource, type Message, type Notify, type SponsoredMessage, type WebPage, type Workspace } from './api'
import { AccountTools, BrowserWindow, InvoiceWindow, MiniAppForm, PollForm, StoryForm } from './ChatTools'
import { contentText, MessageBubble, MessageContent } from './ChatMessage'
import { TelegramLogin } from './TelegramLogin'
import { Avatar, dateLabel, Empty, Err, ExitValue, Modal, StatusPill } from './ui'

type DraftContext = { mode: 'reply' | 'edit'; message: Message }
type MediaType = 'photo' | 'video' | 'audio' | 'document' | 'voice'

export default function Chats({ data, selected, onSelect, notify, onAccountSettings }: {
  data: Workspace; selected: string | null; onSelect: (id: string) => void; notify: Notify; onAccountSettings: (account: Account) => void
}) {
  const account = data.accounts.find((candidate) => candidate.id === selected) ?? data.accounts[0]
  if (!account) return <section className="panel"><Empty title="添加账号后即可打开 Telegram 对话" /></section>
  return <AccountChat key={account.id} account={account} accounts={data.accounts} onSelect={onSelect} notify={notify}
    onAccountSettings={() => onAccountSettings(account)} />
}

function AccountChat({ account, accounts, onSelect, notify, onAccountSettings }: {
  account: Account; accounts: Account[]; onSelect: (id: string) => void; notify: Notify; onAccountSettings: () => void
}) {
  const path = `/accounts/${account.id}`
  const [state, setState] = useState<Account>(account)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState('')
  const [chats, setChats] = useState<Chat[]>([])
  const [chat, setChat] = useState<Chat | null>(null)
  const [archived, setArchived] = useState(false)
  const [folder, setFolder] = useState('')
  const [folders, setFolders] = useState<{ id: number; name: { text: { text: string } } }[]>([])
  const [chatSearch, setChatSearch] = useState('')
  const [limit, setLimit] = useState(50)
  const [history, setHistory] = useState<Message[]>([])
  const [older, setOlder] = useState<number | null>(null)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [historySearch, setHistorySearch] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [chatError, setChatError] = useState('')
  const [draft, setDraft] = useState('')
  const [draftContext, setDraftContext] = useState<DraftContext | null>(null)
  const [sendAt, setSendAt] = useState('')
  const [schedule, setSchedule] = useState(false)
  const [sending, setSending] = useState(false)
  const [attachment, setAttachment] = useState<File | null>(null)
  const [media, setMedia] = useState<MediaType>('document')
  const [action, setAction] = useState<'account' | 'chat' | null>(null)
  const [web, setWeb] = useState<WebPage | null>(null)
  const [invoice, setInvoice] = useState<InvoiceSource | null>(null)
  const [mini, setMini] = useState(false)
  const [story, setStory] = useState(false)
  const [poll, setPoll] = useState(false)
  const [botLogin, setBotLogin] = useState<{ message: Message; row: number; column: number; domain: string; request_write_access: boolean } | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const [forward, setForward] = useState<Message | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Message | null>(null)
  const [sponsored, setSponsored] = useState<SponsoredMessage[]>([])
  const [globalResults, setGlobalResults] = useState<Message[] | null>(null)
  const [mobileChat, setMobileChat] = useState(false)
  const [topicId, setTopicId] = useState<number | null>(null)
  const [topics, setTopics] = useState<{ info: { forum_topic_id: number; name: string } }[] | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  const operation = useRef<string | null>(null)
  const uploaded = useRef<string | null>(null)
  const chatId = chat?.id
  const query = useDeferredValue(chatSearch)
  const phrase = useDeferredValue(searchText)
  const connected = state.auth?.['@type'] === 'authorizationStateReady' && state.status !== 'blocked'
  const channel = chat?.type.is_channel ?? false
  const lastId = history[0]?.id

  const connect = useCallback(async () => {
    setConnecting(true)
    setConnectError('')
    try { setState(await post<Account>(`${path}/connect`)) }
    catch (error) { setConnectError(errorText(error)) }
    finally { setConnecting(false) }
  }, [path])
  const initialConnect = useEffectEvent(() => {
    if (account.status === 'offline' && account.gateway_id) void connect()
  })
  useEffect(() => { initialConnect() }, [])

  const loadChats = useCallback(async (signal?: AbortSignal) => {
    try {
      const params = new URLSearchParams({ query, archived: String(archived), limit: String(limit) })
      if (folder) params.set('folder', folder)
      const result = await api<{ items: Chat[] }>(`${path}/chats?${params}`, { signal })
      if (!signal?.aborted) setChats(result.items)
    } catch (error) { if (!signal?.aborted) setChatError(errorText(error)) }
  }, [archived, folder, limit, path, query])

  const loadFolders = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await api<{ items: { id: number; name: { text: { text: string } } }[] }>(`${path}/chat-folders`, { signal })
      if (!signal?.aborted) setFolders(result.items)
    } catch { if (!signal?.aborted) setFolders([]) }
  }, [path])

  const loadHistory = useCallback(async (before = 0, signal?: AbortSignal) => {
    if (!chatId) return
    if (!before) setChatError('')
    setLoadingHistory(true)
    const oldHeight = messagesRef.current?.scrollHeight ?? 0
    try {
      const topic = topicId ? `&forum_topic=${topicId}` : ''
      const result = await api<{ items: Message[]; next: number | null }>(
        `${path}/chats/${chatId}/history?before=${before}&query=${encodeURIComponent(phrase)}${topic}`, { signal })
      if (signal?.aborted) return
      setOlder(result.next === before ? null : result.next)
      setHistory((old) => before ? [...old, ...result.items.filter((item) => !old.some((existing) => existing.id === item.id))] : result.items)
      requestAnimationFrame(() => {
        const list = messagesRef.current
        if (list) list.scrollTop = before ? list.scrollHeight - oldHeight : list.scrollHeight
      })
    } catch (error) { if (!signal?.aborted) setChatError(errorText(error)) }
    finally { if (!signal?.aborted) setLoadingHistory(false) }
  }, [chatId, path, phrase, topicId])

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    void loadChats(controller.signal)
    return () => controller.abort()
  }, [connected, loadChats])
  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    void loadFolders(controller.signal)
    return () => controller.abort()
  }, [connected, loadFolders])
  useEffect(() => {
    if (!connected || !chatId) return
    void post(`${path}/chats/${chatId}/open`).catch(() => undefined)
    return () => { void post(`${path}/chats/${chatId}/close`).catch(() => undefined) }
  }, [chatId, connected, path])
  useEffect(() => {
    if (!connected || !chatId) return
    const controller = new AbortController()
    void loadHistory(0, controller.signal)
    return () => controller.abort()
  }, [chatId, connected, loadHistory])
  useEffect(() => {
    if (!connected || !chatId || !lastId || phrase) return
    void post(`${path}/chats/${chatId}/read`, { message_ids: [lastId] }).catch(() => undefined)
  }, [chatId, connected, lastId, path, phrase])
  useEffect(() => {
    if (!connected || !channel || !chatId) return
    const controller = new AbortController()
    void api<{ messages: SponsoredMessage[] }>(`${path}/chats/${chatId}/sponsored`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setSponsored(result.messages ?? []) })
      .catch(() => { if (!controller.signal.aborted) setSponsored([]) })
    return () => controller.abort()
  }, [channel, chatId, connected, path])

  const onTelegram = useEffectEvent((raw: string) => {
    const item = JSON.parse(raw) as {
      '@type': string; message?: Message; chat_id?: number; message_ids?: number[]; message_id?: number
      old_message_id?: number; new_content?: Content
    }
    if (item.message && item.message.chat_id === chatId) {
      const incoming = item.message
      setHistory((old) => [incoming, ...old.filter((previous) => previous.id !== incoming.id && previous.id !== item.old_message_id)]
        .sort((a, b) => b.date - a.date || b.id - a.id))
    } else if (item.chat_id === chatId && item['@type'] === 'updateDeleteMessages') {
      setHistory((old) => old.filter((message) => !item.message_ids?.includes(message.id)))
    } else if (item.chat_id === chatId && item['@type'] === 'updateMessageContent' && item.new_content) {
      const content = item.new_content
      setHistory((old) => old.map((message) => message.id === item.message_id ? { ...message, content } : message))
    }
    return item['@type']
  })
  const refreshChats = useEffectEvent(() => { if (connected) void loadChats() })
  const refreshFolders = useEffectEvent(() => { if (connected) void loadFolders() })
  const resetView = useEffectEvent(() => { if (connected) { void loadChats(); void loadHistory() } })
  useEffect(() => {
    const stream = new EventSource(`/api${path}/events`)
    let timer: number | undefined
    stream.addEventListener('state', (event: MessageEvent<string>) => {
      const update = JSON.parse(event.data) as Partial<Account>
      setState((prior) => ({ ...prior, ...update }))
    })
    stream.addEventListener('telegram', (event: MessageEvent<string>) => {
      const kind = onTelegram(event.data)
      if (['updateNewMessage', 'updateChatLastMessage', 'updateChatPosition'].includes(kind)) {
        window.clearTimeout(timer)
        timer = window.setTimeout(refreshChats, 200)
      }
      if (kind === 'updateChatFolders') refreshFolders()
    })
    stream.addEventListener('reset', resetView)
    return () => { stream.close(); window.clearTimeout(timer) }
  }, [path])

  function selectChat(next: Chat) {
    setChat(next)
    setMobileChat(true)
    setHistory([])
    setOlder(null)
    setSponsored([])
    setDraft('')
    setDraftContext(null)
    setAttachment(null)
    setTopicId(null)
    setTopics(null)
    setSearchText('')
    setGlobalResults(null)
    operation.current = null
    uploaded.current = null
  }

  async function send(event?: FormEvent) {
    event?.preventDefault()
    if (sending || !chatId || (!draft.trim() && !attachment)) return
    setSending(true)
    setChatError('')
    operation.current ??= crypto.randomUUID()
    try {
      if (draftContext?.mode === 'edit') {
        const revised = await patch<Message>(`${path}/chats/${chatId}/messages/${draftContext.message.id}`, { text: draft })
        setHistory((old) => old.map((item) => item.id === revised.id ? revised : item))
      } else {
        if (attachment && !uploaded.current) {
          const upload = crypto.randomUUID()
          await api(`${path}/uploads/${upload}`, { method: 'PUT', body: attachment, headers: { 'X-Filename': encodeURIComponent(attachment.name) } })
          uploaded.current = upload
        }
        const result = await post<{ message: Message }>(`${path}/chats/${chatId}/messages`, {
          text: draft, operation_id: operation.current, reply_id: draftContext?.message.id, upload_id: uploaded.current, media,
          send_at: schedule && sendAt ? Math.floor(new Date(sendAt).getTime() / 1000) : null, forum_topic: topicId,
        })
        if (schedule) notify('消息已安排发送')
        else setHistory((old) => [result.message, ...old.filter((item) => item.id !== result.message.id)])
      }
      setDraft('')
      setDraftContext(null)
      setAttachment(null)
      setSchedule(false)
      operation.current = null
      uploaded.current = null
      requestAnimationFrame(() => { const list = messagesRef.current; if (list) list.scrollTop = list.scrollHeight })
    } catch (error) { setChatError(errorText(error)) }
    finally { setSending(false) }
  }

  async function openExternal(url: string) {
    try { setWeb(await post<WebPage>(`${path}/web`, { url })); setLink(null) }
    catch (error) { notify(errorText(error), 'error') }
  }
  async function searchAll(event: FormEvent) {
    event.preventDefault()
    if (!chatSearch.trim()) return
    try { setGlobalResults((await api<{ messages: Message[] }>(`${path}/search?query=${encodeURIComponent(chatSearch)}`)).messages) }
    catch (error) { notify(errorText(error), 'error') }
  }
  async function searchResult(message: Message) {
    try { selectChat(await api<Chat>(`${path}/chats/${message.chat_id}`)) }
    catch (error) { notify(errorText(error), 'error') }
  }
  async function botButton(message: Message, row: number, column: number, grant = false, writeAccess = false) {
    try {
      const result = await post<{ web?: WebPage; invoice?: InvoiceSource; answer?: { text?: string; url?: string }; login?: { domain: string; request_write_access: boolean } }>(
        `${path}/chats/${message.chat_id}/messages/${message.id}/button`, { row, column, authorize_login: grant, write_access: writeAccess },
      )
      if (result.web) setWeb(result.web)
      if (result.invoice) setInvoice(result.invoice)
      if (result.answer?.text) notify(result.answer.text)
      if (result.answer?.url) setLink(result.answer.url)
      setBotLogin(result.login ? { ...result.login, message, row, column } : null)
    } catch (error) { notify(errorText(error), 'error') }
  }
  async function mutate(message: Message, kind: 'reaction' | 'delete' | 'forward', argument?: number | boolean) {
    const url = `${path}/chats/${message.chat_id}/messages/${message.id}`
    try {
      if (kind === 'reaction') {
        await post(`${url}/reaction`, { emoji: '👍', remove: message.interaction_info?.reactions?.reactions?.some((item) => item.type.emoji === '👍' && item.is_chosen) ?? false })
        await loadHistory()
      } else if (kind === 'delete') {
        await api(`${url}?revoke=${argument === true}`, { method: 'DELETE' })
        setHistory((old) => old.filter((item) => item.id !== message.id))
        setDeleteTarget(null)
      } else {
        await post(`${url}/forward`, { target_chat_id: argument })
        setForward(null)
        notify('已转发消息')
      }
    } catch (error) { notify(errorText(error), 'error') }
  }
  const flooded = (state.flood_until ?? 0) > Date.now() / 1000
  return <>
    <section className="page-title chat-title"><div><h1>Telegram 对话</h1><p>切换账号，在当前 Resin 出口下收发消息。</p></div>
      <button className="button secondary" onClick={onAccountSettings}><Settings2 size={17} />账号设置</button></section>
    <section className={`chat-shell panel ${mobileChat ? 'mobile-open' : ''}`}>
      <aside className="chat-list">
        <div className="chat-identity"><Avatar name={account.name} /><div><label htmlFor="chat-account">当前账号</label>
          <select id="chat-account" value={account.id} onChange={(event) => onSelect(event.target.value)}>{accounts.map((candidate) =>
            <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}</select></div><StatusPill status={state.status} /></div>
        {connected ? <>
          <div className="chat-controls"><form className="search-field" onSubmit={searchAll}><Search size={16} />
            <input aria-label="搜索对话" placeholder="搜索对话（回车搜索消息）" value={chatSearch} onChange={(event) => setChatSearch(event.target.value)} /></form>
            <button className={`icon-button ${archived ? 'pressed' : ''}`} title="切换归档对话" aria-label="切换归档对话" aria-pressed={archived}
              onClick={() => { setArchived((value) => !value); setFolder('') }}><Archive size={17} /></button></div>
          {folders.length ? <div className="chat-search"><select aria-label="聊天文件夹" value={folder}
            onChange={(event) => { setFolder(event.target.value); setArchived(false) }}><option value="">主列表</option>
            {folders.map((item) => <option key={item.id} value={item.id}>{item.name.text.text}</option>)}</select></div> : null}
          <div className="chat-list-scroll">{globalResults ? <>
            <div className="list-caption"><strong>消息搜索结果</strong><button className="icon-button" aria-label="关闭搜索结果" onClick={() => setGlobalResults(null)}><X size={16} /></button></div>
            {globalResults.length ? globalResults.map((message) => <button className="chat-preview" key={`${message.chat_id}-${message.id}`}
              onClick={() => void searchResult(message)}><MessageCircle size={17} /><span><strong>{chats.find((candidate) => candidate.id === message.chat_id)?.title ?? message.chat_id}</strong><small>{contentText(message.content)}</small></span></button>)
              : <p className="list-caption muted">没有匹配的消息。</p>}
          </> : chats.map((item) => <button className={`chat-preview ${item.id === chatId ? 'selected' : ''}`} key={item.id} onClick={() => selectChat(item)}>
            <Avatar name={item.title} /><span><strong>{item.title}</strong><small>{item.last_message ? contentText(item.last_message.content) : '暂无消息'}</small></span>
            {item.unread_count ? <em>{item.unread_count}</em> : null}</button>)}
          {!globalResults && !chats.length ? <p className="list-caption muted">{archived ? '暂无归档对话' : '暂无匹配的对话'}</p> : null}
          {!globalResults && !query && chats.length >= limit && limit < 100 ? <button className="button secondary compact list-more" onClick={() => setLimit((old) => old + 25)}>加载更多对话</button> : null}</div>
          <div className="chat-list-foot"><button className="button secondary compact" onClick={() => setAction('account')}><Settings2 size={15} />Telegram 工具</button><ExitValue route={state.egress} /></div>
        </> : <div className="chat-list-foot"><ExitValue route={state.egress} /></div>}
      </aside>
      <div className="chat-main">
        {!connected ? <TelegramLogin account={{ ...state, gateway_id: account.gateway_id }} path={path} connecting={connecting} error={connectError} onConnect={connect}
          onSettings={onAccountSettings} onUpdate={setState} /> : chat ? <>
          <div className="chat-heading"><button className="icon-button mobile-back" onClick={() => setMobileChat(false)} aria-label="返回对话列表"><ArrowLeft size={19} /></button>
            <Avatar name={chat.title} small /><div><h2>{chat.title}</h2><span>{chat.type['@type'] === 'chatTypeSecretChat' ? '秘密聊天' : channel ? '频道' : 'Telegram 对话'}</span></div>
            <div className="chat-heading-actions">
              {chat.view_as_topics ? <button className="button secondary compact" onClick={() => {
                void post<{ topics: { info: { forum_topic_id: number; name: string } }[] }>(`${path}/actions/forums`, { chat_id: chatId, values: { query: '' } })
                  .then((result) => setTopics(result.topics ?? [])).catch((error: unknown) => notify(errorText(error), 'error'))
              }}>话题</button> : null}
              <button className="icon-button" aria-label="搜索当前对话" title="搜索当前对话" onClick={() => { setHistorySearch((value) => !value); setSearchText('') }}><Search size={18} /></button>
              <button className="icon-button" aria-label="对话工具" title="对话工具" onClick={() => setAction('chat')}><Ellipsis size={21} /></button></div></div>
          {topics ? <div className="chat-search"><select aria-label="切换话题" value={topicId ?? ''} onChange={(event) => setTopicId(Number(event.target.value) || null)}>
            <option value="">全部话题</option>{topics.map(({ info }) => <option key={info.forum_topic_id} value={info.forum_topic_id}>{info.name}</option>)}</select></div> : null}
          {historySearch ? <div className="chat-search"><label className="search-field"><Search size={15} /><input autoFocus aria-label="关键词" placeholder="输入关键词" value={searchText}
            onChange={(event) => setSearchText(event.target.value)} /></label></div> : null}
          <div className="messages" ref={messagesRef}><div className="message-stack">
            {older ? <button className="button secondary compact history-more" disabled={loadingHistory} onClick={() => void loadHistory(older)}>加载较早消息</button> : null}
            {!history.length ? <Empty title={loadingHistory ? '正在加载消息…' : '没有消息'} /> : null}
            {history.slice().reverse().map((message) => <MessageBubble key={message.id} path={path} message={message}
              onLink={setLink} onInvoice={setInvoice} onBot={(row, column) => void botButton(message, row, column)}
              onReply={() => setDraftContext({ mode: 'reply', message })}
              onEdit={() => { setDraftContext({ mode: 'edit', message }); setDraft(contentText(message.content)); operation.current = null }}
              onReact={() => void mutate(message, 'reaction')} onForward={() => setForward(message)} onDelete={() => setDeleteTarget(message)}
              onVote={(options) => { void post(`${path}/chats/${message.chat_id}/messages/${message.id}/vote`, { option_ids: options })
                .then(() => loadHistory()).catch((error: unknown) => notify(errorText(error), 'error')) }} />)}
            {sponsored.map((item) => <div className="sponsored" key={item.message_id}><strong>赞助消息</strong> {item.sponsor?.name}
              <MessageContent path={path} content={item.content} onLink={setLink} /></div>)}
          </div></div>
          <div className="compose">
            <Err message={chatError} />{flooded ? <p className="state-note">Telegram 要求等待至 {dateLabel(state.flood_until ?? 0)}。</p> : null}
            {draftContext ? <div className="draft-anchor"><span>{draftContext.mode === 'reply' ? '回复' : '编辑'} · {contentText(draftContext.message.content).slice(0, 75)}</span>
              <button className="icon-button" aria-label="取消回复或编辑" onClick={() => { if (draftContext.mode === 'edit') setDraft(''); setDraftContext(null) }}><X size={16} /></button></div> : null}
            {attachment ? <div className="draft-anchor"><span><Paperclip size={15} />{attachment.name}</span>
              <select aria-label="附件发送类型" value={media} onChange={(event) => setMedia(event.target.value as MediaType)}>
                <option value="document">文件</option><option value="photo">图片</option><option value="video">视频</option><option value="audio">音频</option><option value="voice">语音消息</option>
              </select><button className="icon-button" aria-label="移除附件" onClick={() => { setAttachment(null); uploaded.current = null; operation.current = null }}><X size={16} /></button></div> : null}
            {schedule ? <label className="schedule-line">定时发送 <input type="datetime-local" aria-label="定时发送时间" value={sendAt} onChange={(event) => setSendAt(event.target.value)} />
              <button className="icon-button" aria-label="取消定时发送" onClick={() => setSchedule(false)}><X size={15} /></button></label> : null}
            <form className="compose-form" onSubmit={(event) => void send(event)}>
              <input ref={fileInput} className="sr-only" type="file" tabIndex={-1} onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) {
                  setAttachment(file)
                  setMedia(file.type.startsWith('image/') ? 'photo' : file.type.startsWith('video/') ? 'video' : 'document')
                  uploaded.current = null
                  operation.current = null
                }
                event.target.value = ''
              }} />
              <button className="icon-button" title="添加附件" aria-label="添加附件" type="button" onClick={() => fileInput.current?.click()} disabled={sending || draftContext?.mode === 'edit'}><Paperclip size={19} /></button>
              <button className="icon-button" title="创建投票" aria-label="创建投票" type="button" onClick={() => setPoll(true)}><ChartNoAxesColumn size={17} /></button>
              <textarea aria-label="消息" rows={1} placeholder="输入消息…" value={draft} onChange={(event) => { setDraft(event.target.value); operation.current = null }}
                onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
              <button className="icon-button" title="定时发送" aria-label="定时发送" type="button" onClick={() => setSchedule((value) => !value)} disabled={draftContext?.mode === 'edit'}><Clock3 size={17} /></button>
              <button className="button primary send-button" disabled={sending || flooded || (!draft.trim() && !attachment) || (schedule && !sendAt)}><Send size={16} />{sending ? '提交中…' : draftContext?.mode === 'edit' ? '保存' : '发送'}</button>
            </form>
          </div>
        </> : <div className="chat-placeholder"><Empty title="选择一个 Telegram 对话"><p>从左侧打开私聊、群组或频道。</p></Empty>
          <div className="placeholder-actions"><button className="button secondary" onClick={() => setAction('account')}><Plus size={16} />发起对话</button>
            <button className="button secondary" onClick={() => setMini(true)}><Globe2 size={16} />打开小程序</button>
            <button className="button secondary" onClick={() => setStory(true)}><ImagePlus size={16} />发布故事</button></div></div>}
      </div>
    </section>
    {action ? <AccountTools path={path} scope={action} chatId={chatId ?? null} telegramId={account.telegram_id}
      onClose={() => setAction(null)} onChat={(next) => { setAction(null); setChats((old) => [next, ...old.filter((item) => item.id !== next.id)]); selectChat(next) }}
      onMini={() => { setAction(null); setMini(true) }} onStory={() => { setAction(null); setStory(true) }} onLink={setLink}
      onLogout={() => { void post<Account>(`${path}/auth`, { step: 'logout' }).then((value) => { setState(value); setAction(null) }).catch((error: unknown) => notify(errorText(error), 'error')) }} /> : null}
    {mini ? <MiniAppForm path={path} chatId={chatId ?? null} onOpen={(page) => { setMini(false); setWeb(page) }} onClose={() => setMini(false)} /> : null}
    {story ? <StoryForm path={path} onClose={() => setStory(false)} onPosted={() => { setStory(false); notify('故事已提交发布') }} /> : null}
    {poll && chatId ? <PollForm path={`${path}/chats/${chatId}`} onClose={() => setPoll(false)} onSent={(message) => {
      setHistory((old) => [message, ...old.filter((item) => item.id !== message.id)])
      setPoll(false)
    }} /> : null}
    {botLogin ? <Modal title="允许 Telegram 网站授权" description={botLogin.domain} onClose={() => setBotLogin(null)}>
      <form className="form" onSubmit={(event) => {
        event.preventDefault()
        void botButton(botLogin.message, botLogin.row, botLogin.column, true, new FormData(event.currentTarget).has('write_access'))
      }}>
        {botLogin.request_write_access ? <label className="check-line"><input type="checkbox" name="write_access" />允许机器人发消息</label> : null}
        <div className="modal-actions"><button className="button primary">授权并打开</button></div>
      </form></Modal> : null}
    {web ? <BrowserWindow key={web.id} page={web} path={path} onClose={() => setWeb(null)} onInvoice={(slug) => setInvoice({ slug })} onNavigate={openExternal} notify={notify} /> : null}
    {invoice ? <InvoiceWindow path={path} source={invoice} onClose={() => setInvoice(null)} onWeb={setWeb} notify={notify} /> : null}
    {link ? <Modal title="打开外部网页" onClose={() => setLink(null)}><p className="external-url">{link}</p>
      <div className="modal-actions"><button className="button secondary" onClick={() => setLink(null)}>取消</button>
        <button className="button primary" onClick={() => void openExternal(link)}><ArrowUpRight size={16} />使用当前 Resin 出口打开</button></div></Modal> : null}
    {forward ? <Modal title="转发到对话" onClose={() => setForward(null)}><div className="forward-list">{chats.map((item) => <button key={item.id} className="chat-preview"
      onClick={() => void mutate(forward, 'forward', item.id)}><Avatar name={item.title} /><strong>{item.title}</strong><ArrowUpRight size={16} /></button>)}</div></Modal> : null}
    {deleteTarget ? <Modal title="删除消息" description={contentText(deleteTarget.content).slice(0, 100)} onClose={() => setDeleteTarget(null)}>
      <div className="modal-actions"><button className="button secondary" onClick={() => void mutate(deleteTarget, 'delete', false)}>仅从自己删除</button>
        <button className="button danger" onClick={() => void mutate(deleteTarget, 'delete', true)}>为所有人删除</button></div></Modal> : null}
  </>
}
