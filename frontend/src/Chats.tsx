import { Fragment, useCallback, useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Archive, ArrowDown, ArrowLeft, ArrowUpRight, Bell, BellOff, ChartNoAxesColumn, Clock3, Ellipsis, Folder, Globe2, ImagePlus, ListChecks, Maximize, Menu, MessageCircle, Minimize, PanelRight, Paperclip, Plus, Search, Send, Settings2, Smile, SquarePen, Terminal, UserPlus, X } from 'lucide-react'
import { api, errorText, patch, post, type Account, type Chat, type ChatInfo, type Content, type FormattedText, type InvoiceSource, type Message, type Notify, type Photo, type SenderInfo, type SponsoredMessage, type TdFile, type WebPage, type Workspace } from './api'
import { ContactImportModal, ContactsModal, DevicesModal, FoldersModal, PrivacySecurityModal, ProfileModal } from './AccountManageModals'
import { ChatInfoSidebar } from './ChatInfoSidebar'
import { NewChannelModal, NewGroupModal, StartChatModal } from './CreateChatModals'
import { AccountTools, BrowserWindow, InvoiceWindow, MiniAppForm, PollForm, StoryForm } from './ChatTools'
import { canEditCaption, contentText, MessageBubble, RichText, SponsoredCard } from './ChatMessage'
import { CloudDraft, draftPath, findDraft, useCloudDraft } from './CloudDraft'
import { ConnectionLog } from './ConnectionLog'
import { ConversationRow, PinnedMessages, ScheduledMessages, type ChatPosition, type ConversationAction } from './ConversationTools'
import { EntityPicker } from './EntityPicker'
import { MessageContentForm, ReactionPicker } from './MessageExtras'
import { MessageInfo } from './MessageTools'
import { ImageCrop, uploadAttachment, VoiceButton } from './MediaTools'
import { StoryLibrary } from './StoryLibrary'
import { StickerPicker } from './StickerPicker'
import { PurchaseWindow } from './PurchaseWindow'
import { isSoundAllowed, playMessageSound } from './sound'
import { TelegramDrawer, type AccountPanelKind } from './TelegramDrawer'
import { TelegramLogin } from './TelegramLogin'
import { Avatar, browserLink, ChatAvatar, dateLabel, Empty, Err, ExitValue, messageDayKey, messageDayLabel, Modal, openContextMenu, StatusPill } from './ui'

const CHAT_INFO_KEY = 'telegram-panel-chat-info'
function savedShowInfo(): boolean {
  try { return localStorage.getItem(CHAT_INFO_KEY) === '1' }
  catch { return false }
}

const CHAT_ACTIONS: Record<string, string> = {
  chatActionTyping: '正在输入…',
  chatActionRecordingVoiceNote: '正在录音…',
  chatActionUploadingVoiceNote: '正在发送语音…',
  chatActionRecordingVideo: '正在录制视频…',
  chatActionUploadingVideo: '正在发送视频…',
  chatActionUploadingPhoto: '正在发送图片…',
  chatActionUploadingDocument: '正在发送文件…',
  chatActionChoosingSticker: '正在选择贴纸…',
}

function senderKey(message: Message): string | null {
  const sender = message.sender_id
  if (!sender) return null
  if (sender['@type'] === 'messageSenderUser' && sender.user_id) return `u:${sender.user_id}`
  if (sender['@type'] === 'messageSenderChat' && sender.chat_id) return `c:${sender.chat_id}`
  return null
}

type Editing = { message: Message; text: string; format: 'plain' | 'markdown'; caption: boolean }
type MediaType = 'photo' | 'video' | 'audio' | 'document' | 'voice'
type InlineBotResult = {
  id: string; title?: string; description?: string; url?: string
  photo?: Photo
  thumbnail?: { file: TdFile }
  animation?: { thumbnail?: { file: TdFile } }
  video?: { thumbnail?: { file: TdFile } }
}
type InlineBotState = {
  bot: string; query: string; bot_user_id: number; inline_query_id: string
  results: InlineBotResult[]; next_offset: string; loading: boolean
}
type LinkResult =
  | { kind: 'external' | 'unsupported' }
  | { kind: 'chat'; chat: Chat; draft?: string }
  | { kind: 'bot_start'; chat: Chat }
  | { kind: 'profile'; chat: Chat }
  | { kind: 'message'; chat: Chat; message: Message; topic?: number }
  | { kind: 'invite'; title: string; member_count?: number; creates_join_request: boolean }
  | { kind: 'invoice'; slug: string }
  | { kind: 'mini'; bot_user_id?: number; short_name: string; start_parameter: string }

export default function Chats({ data, selected, onSelect, notify, onAccountSettings }: {
  data: Workspace; selected: string | null; onSelect: (id: string) => void; notify: Notify; onAccountSettings: (account: Account) => void
}) {
  const account = data.accounts.find((candidate) => candidate.id === selected) ?? data.accounts[0]
  const [draftEntries] = useState(() => new Map<string, CloudDraft>())
  const [fullscreen, setFullscreen] = useState(false)
  const scrollBeforeFullscreen = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (!fullscreen && scrollBeforeFullscreen.current !== null) {
      window.scrollTo(0, scrollBeforeFullscreen.current)
      scrollBeforeFullscreen.current = null
    }
  }, [fullscreen])

  useEffect(() => {
    if (!fullscreen) return
    function exitOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
        setFullscreen(false)
      }
    }
    window.addEventListener('keydown', exitOnEscape)
    return () => window.removeEventListener('keydown', exitOnEscape)
  }, [fullscreen])

  function toggleFullscreen() {
    if (!fullscreen) scrollBeforeFullscreen.current = window.scrollY
    setFullscreen(!fullscreen)
  }

  if (!account) return <section className="panel"><Empty title="添加账号后即可打开 Telegram 对话" /></section>
  return <AccountChat key={account.id} account={account} accounts={data.accounts} draftEntries={draftEntries} onSelect={onSelect} notify={notify}
    onAccountSettings={() => onAccountSettings(account)} fullscreen={fullscreen} onToggleFullscreen={toggleFullscreen} />
}

function AccountChat({ account, accounts, draftEntries, onSelect, notify, onAccountSettings, fullscreen, onToggleFullscreen }: {
  account: Account; accounts: Account[]; draftEntries: Map<string, CloudDraft>; onSelect: (id: string) => void; notify: Notify; onAccountSettings: () => void
  fullscreen: boolean; onToggleFullscreen: () => void
}) {
  const path = `/accounts/${account.id}`
  const [state, setState] = useState<Account>(account)
  const [connecting, setConnecting] = useState(false)
  const [changingDiagnostics, setChangingDiagnostics] = useState(false)
  const [connectError, setConnectError] = useState('')
  const [chats, setChats] = useState<Chat[]>([])
  const [chat, setChat] = useState<Chat | null>(null)
  const [archived, setArchived] = useState(false)
  const [folder, setFolder] = useState('')
  const [folders, setFolders] = useState<{ id: number; name: { text: { text: string } } }[]>([])
  const [chatSearch, setChatSearch] = useState('')
  const [limit, setLimit] = useState(50)
  const [history, setHistory] = useState<Message[]>([])
  const [senders, setSenders] = useState<Record<string, SenderInfo>>({})
  const [older, setOlder] = useState<number | null>(null)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [typingText, setTypingText] = useState('')
  const [attachSheet, setAttachSheet] = useState(false)
  const [joiningChat, setJoiningChat] = useState(false)
  const [inlineBot, setInlineBot] = useState<InlineBotState | null>(null)
  const [sendingInline, setSendingInline] = useState(false)
  const typingTimer = useRef<number | undefined>(undefined)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const sendMenuRef = useRef<HTMLDivElement>(null)
  const [historySearch, setHistorySearch] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [chatError, setChatError] = useState('')
  const [editing, setEditing] = useState<Editing | null>(null)
  const [markupPreview, setMarkupPreview] = useState<FormattedText | null>(null)
  const [sendAt, setSendAt] = useState('')
  const [schedule, setSchedule] = useState(false)
  const [sending, setSending] = useState(false)
  const [attachment, setAttachment] = useState<File | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [crop, setCrop] = useState(false)
  const [clip, setClip] = useState(false)
  const [clipStart, setClipStart] = useState('')
  const [clipEnd, setClipEnd] = useState('')
  const [media, setMedia] = useState<MediaType>('document')
  const [action, setAction] = useState<'account' | 'chat' | null>(null)
  const [initialAction, setInitialAction] = useState<string>()
  const [accountPanel, setAccountPanel] = useState<AccountPanelKind | 'vcard_import' | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [web, setWeb] = useState<WebPage | null>(null)
  const [invoice, setInvoice] = useState<InvoiceSource | null>(null)
  const [mini, setMini] = useState(false)
  const [story, setStory] = useState(false)
  const [storyLibrary, setStoryLibrary] = useState<{ label: string; id?: number } | null>(null)
  const [stickerPicker, setStickerPicker] = useState(false)
  const [purchase, setPurchase] = useState(false)
  const [poll, setPoll] = useState(false)
  const [extra, setExtra] = useState(false)
  const [reactionPicker, setReactionPicker] = useState<Message | null>(null)
  const [closePoll, setClosePoll] = useState<Message | null>(null)
  const [botLogin, setBotLogin] = useState<{ message: Message; row: number; column: number; domain: string; request_write_access: boolean } | null>(null)
  const [botStart, setBotStart] = useState<{ chatId: number; url: string; operationId: string } | null>(null)
  const [startingBot, setStartingBot] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const [invite, setInvite] = useState<{ url: string; title: string; member_count?: number; creates_join_request: boolean } | null>(null)
  const [profile, setProfile] = useState<Chat | null>(null)
  const [messageInfo, setMessageInfo] = useState<Message | null>(null)
  const [highlighted, setHighlighted] = useState<Message | null>(null)
  const [pinTarget, setPinTarget] = useState<Message | null>(null)
  const [pinError, setPinError] = useState('')
  const [changingPin, setChangingPin] = useState(false)
  const [pinRevision, setPinRevision] = useState(0)
  const [chatListRevision, setChatListRevision] = useState(0)
  const [scheduledChat, setScheduledChat] = useState<Chat | null>(null)
  const [selection, setSelection] = useState<Set<number> | null>(null)
  const [batch, setBatch] = useState<'forward' | 'delete' | null>(null)
  const [forward, setForward] = useState<Message | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Message | null>(null)
  const [sponsored, setSponsored] = useState<SponsoredMessage[]>([])
  const [globalResults, setGlobalResults] = useState<Message[] | null>(null)
  const [globalNames, setGlobalNames] = useState<Record<string, string>>({})
  const [mobileChat, setMobileChat] = useState(false)
  const [showInfo, setShowInfo] = useState(savedShowInfo)
  const [chatInfo, setChatInfo] = useState<ChatInfo | null>(null)
  const [loadingInfo, setLoadingInfo] = useState(false)
  const [mutingChat, setMutingChat] = useState(false)
  const headerMenuRef = useRef<HTMLDivElement>(null)
  const [topicId, setTopicId] = useState<number | null>(null)
  const [topics, setTopics] = useState<{ info: { forum_topic_id: number; name: string } }[] | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  const operation = useRef<string | null>(null)
  const operationPayload = useRef<string | null>(null)
  const batchOperation = useRef<string | null>(null)
  const uploaded = useRef<string | null>(null)
  const uploadIdentity = useRef<string | null>(null)
  const chatView = useRef(0)
  const connectionView = useRef(0)
  const connectionPending = useRef(false)
  const pendingCommands = useRef(new Set<string>())
  const sendResults = useRef(new Map<number, boolean>())
  const pendingOperation = useRef<{ message: number; id: string } | null>(null)
  const chatId = chat?.id
  const query = useDeferredValue(chatSearch)
  const phrase = useDeferredValue(searchText)
  const connected = state.auth?.['@type'] === 'authorizationStateReady' && state.status !== 'blocked' && state.status !== 'worker_error'
  const cloud = useCloudDraft(draftEntries, connected && chatId ? draftPath(path, chatId, topicId) : null)
  const draft = editing?.text ?? cloud.view.value.text
  const format = editing?.format ?? cloud.view.value.format
  const replyId = cloud.view.value.reply_id
  const reply = replyId ? history.find((item) => item.id === replyId) : null
  const historyById = new Map(history.map((message) => [message.id, message]))
  const draftUnavailable = !cloud.view.loaded || cloud.view.unsupported
  const channel = chat?.type.is_channel ?? false
  const lastId = history[0]?.id

  const closeDiagnostics = useCallback(() => {
    setState((prior) => ({ ...prior, diagnostics_enabled: false }))
  }, [])
  async function toggleDiagnostics() {
    setChangingDiagnostics(true)
    try {
      const { enabled } = await api<{ enabled: boolean }>(`${path}/diagnostics`, {
        method: 'PUT', body: JSON.stringify({ enabled: !state.diagnostics_enabled }),
      })
      setState((prior) => ({ ...prior, diagnostics_enabled: enabled }))
    } catch (error) { notify(errorText(error), 'error') }
    finally { setChangingDiagnostics(false) }
  }

  const connect = useCallback(async () => {
    if (connectionPending.current) return
    connectionPending.current = true
    const version = connectionView.current
    setConnecting(true)
    setConnectError('')
    try {
      const latest = await post<Account>(`${path}/connect`)
      if (connectionView.current === version) setState(latest)
    }
    catch (error) { setConnectError(errorText(error)) }
    finally { connectionPending.current = false; setConnecting(false) }
  }, [path])
  const initialConnect = useEffectEvent(() => {
    if (account.status === 'offline' && (account.gateway_id || account.proxy_node_id)) void connect()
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
    const view = chatView.current
    if (!before) setChatError('')
    setLoadingHistory(true)
    const oldHeight = messagesRef.current?.scrollHeight ?? 0
    try {
      const topic = topicId ? `&forum_topic=${topicId}` : ''
      const around = !before && !phrase && highlighted?.chat_id === chatId ? `&around=${highlighted.id}` : ''
      const result = await api<{ items: Message[]; next: number | null; senders?: Record<string, SenderInfo> }>(
        `${path}/chats/${chatId}/history?before=${before}&query=${encodeURIComponent(phrase)}${topic}${around}`, { signal })
      if (signal?.aborted || chatView.current !== view) return
      setOlder(result.next === before ? null : result.next)
      if (result.senders) setSenders((old) => before ? { ...old, ...result.senders } : { ...result.senders })
      setHistory((old) => {
        if (before) return [...old, ...result.items.filter((item) => !old.some((existing) => existing.id === item.id))]
        if (!phrase && highlighted?.chat_id === chatId && !result.items.some((item) => item.id === highlighted.id)) {
          return [...result.items, highlighted].sort((a, b) => b.date - a.date || b.id - a.id)
        }
        return result.items
      })
      requestAnimationFrame(() => {
        if (signal?.aborted || chatView.current !== view) return
        const list = messagesRef.current
        const target = around && highlighted ? list?.querySelector(`[data-message="${highlighted.id}"]`) : null
        if (target) target.scrollIntoView({ block: 'center' })
        else if (list) list.scrollTop = before ? list.scrollHeight - oldHeight : list.scrollHeight
      })
    } catch (error) { if (!signal?.aborted && chatView.current === view) setChatError(errorText(error)) }
    finally { if (!signal?.aborted && chatView.current === view) setLoadingHistory(false) }
  }, [chatId, highlighted, path, phrase, topicId])

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    void loadChats(controller.signal)
    return () => controller.abort()
  }, [chatListRevision, connected, loadChats])
  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    void loadFolders(controller.signal)
    return () => controller.abort()
  }, [connected, loadFolders])
  useEffect(() => {
    if (!connected || !chatId) return
    let opened = false
    const sync = () => {
      const visible = !document.hidden
      if (visible && !opened) {
        opened = true
        void post(`${path}/chats/${chatId}/open`).catch(() => undefined)
      } else if (!visible && opened) {
        opened = false
        void post(`${path}/chats/${chatId}/close`).catch(() => undefined)
      }
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      if (opened) void post(`${path}/chats/${chatId}/close`).catch(() => undefined)
    }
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
    if (!connected || !chatId) { setChatInfo(null); return }
    const controller = new AbortController()
    setLoadingInfo(true)
    setChatInfo(null)
    void api<ChatInfo>(`${path}/chats/${chatId}/info`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setChatInfo(result) })
      .catch(() => { if (!controller.signal.aborted) setChatInfo(null) })
      .finally(() => { if (!controller.signal.aborted) setLoadingInfo(false) })
    return () => controller.abort()
  }, [chatId, connected, path])
  useEffect(() => {
    if (!connected || !channel || !chatId) return
    const controller = new AbortController()
    void api<{ messages: SponsoredMessage[] }>(`${path}/chats/${chatId}/sponsored`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setSponsored(result.messages ?? []) })
      .catch(() => { if (!controller.signal.aborted) setSponsored([]) })
    return () => controller.abort()
  }, [channel, chatId, connected, path])

  useEffect(() => {
    if (!connected || !chatId || editing) { setInlineBot(null); return }
    const match = /^@([a-zA-Z0-9_]{3,32})\s+(.*)$/s.exec(draft)
    if (!match) { setInlineBot(null); return }
    const [, botName, botQuery] = match
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setInlineBot((prev) => prev && prev.bot === botName ? { ...prev, query: botQuery, loading: true }
        : { bot: botName, query: botQuery, bot_user_id: 0, inline_query_id: '', results: [], next_offset: '', loading: true })
      void api<{ available: boolean; bot_user_id?: number; inline_query_id?: string; results?: InlineBotResult[]; next_offset?: string }>(
        `${path}/inline-query?bot=${encodeURIComponent(botName)}&chat_id=${chatId}&query=${encodeURIComponent(botQuery)}`,
        { signal: controller.signal },
      ).then((res) => {
        if (controller.signal.aborted) return
        if (!res.available) { setInlineBot(null); return }
        setInlineBot({
          bot: botName, query: botQuery, bot_user_id: res.bot_user_id ?? 0,
          inline_query_id: res.inline_query_id ?? '', results: res.results ?? [],
          next_offset: res.next_offset ?? '', loading: false,
        })
      }).catch(() => { if (!controller.signal.aborted) setInlineBot(null) })
    }, 300)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [chatId, connected, draft, editing, path])

  async function sendInlineResult(item: InlineBotResult) {
    if (!inlineBot || !chatId || sendingInline) return
    setSendingInline(true)
    try {
      await post(`${path}/actions/send_inline`, {
        chat_id: chatId, forum_topic: topicId,
        values: { query_id: inlineBot.inline_query_id, result_id: item.id },
      })
      setInlineBot(null)
      changeComposer({ text: '' })
      void loadHistory()
    } catch (failure) { notify(errorText(failure), 'error') }
    finally { setSendingInline(false) }
  }

  async function loadMoreInline() {
    if (!inlineBot || !inlineBot.next_offset || !chatId || inlineBot.loading) return
    setInlineBot((prev) => prev ? { ...prev, loading: true } : null)
    try {
      const res = await api<{ available: boolean; inline_query_id?: string; results?: InlineBotResult[]; next_offset?: string }>(
        `${path}/inline-query?bot=${encodeURIComponent(inlineBot.bot)}&chat_id=${chatId}&query=${encodeURIComponent(inlineBot.query)}&offset=${encodeURIComponent(inlineBot.next_offset)}`,
      )
      setInlineBot((prev) => prev ? {
        ...prev,
        inline_query_id: res.inline_query_id ?? prev.inline_query_id,
        results: res.results ?? [],
        next_offset: res.next_offset ?? '',
        loading: false,
      } : null)
    } catch { setInlineBot((prev) => prev ? { ...prev, loading: false } : null) }
  }

  async function joinCurrentChat() {
    if (!chat || joiningChat) return
    setJoiningChat(true)
    try {
      await post(`${path}/actions/join`, { chat_id: chat.id, values: {} })
      setChatInfo((prior) => prior ? { ...prior, is_member: true } : prior)
      setChatListRevision((value) => value + 1)
      notify(channel ? `已加入频道「${chat.title}」` : `已加入群组「${chat.title}」`)
    } catch (failure) { notify(errorText(failure), 'error') }
    finally { setJoiningChat(false) }
  }

  const onTelegram = useEffectEvent((raw: string) => {
    const item = JSON.parse(raw) as {
      '@type': string; message?: Message; chat_id?: number; message_ids?: number[]; message_id?: number
      old_message_id?: number; new_content?: Content; forum_topic_id?: number; interaction_info?: Message['interaction_info']
      is_pinned?: boolean; notification_settings?: Chat['notification_settings']; action?: { '@type': string }
    }
    if (item.message && item.old_message_id && ['updateMessageSendSucceeded', 'updateMessageSendFailed'].includes(item['@type'])) {
      const target = item.message.chat_id
      const incomingTopic = item.message.topic_id?.forum_topic_id
      const sent = item['@type'] === 'updateMessageSendSucceeded'
      if (pendingOperation.current?.message === item.old_message_id) {
        if (operation.current === pendingOperation.current.id) operation.current = null
        pendingOperation.current = null
      }
      const matchingTopic = incomingTopic && draftEntries.get(draftPath(path, target, incomingTopic))?.finishSend(item.old_message_id, sent)
      if (!matchingTopic && !draftEntries.get(draftPath(path, target, null))?.finishSend(item.old_message_id, sent) && sending) {
        sendResults.current.set(item.old_message_id, sent)
      }
    }
    if (item.chat_id === chatId && ((item['@type'] === 'updateChatDraftMessage' && !topicId)
        || (item['@type'] === 'updateForumTopic' && item.forum_topic_id === topicId))) void cloud.entry?.refresh()
    if (item.message && !item.message.scheduling_state && item.message.chat_id === chatId
        && (!topicId || item.message.topic_id?.forum_topic_id === topicId)) {
      const incoming = item.message
      if (item['@type'] === 'updateNewMessage' && !incoming.is_outgoing && !document.hidden
          && !(chat?.notification_settings?.mute_for && chat.notification_settings.mute_for > 0) && isSoundAllowed()) {
        playMessageSound()
      }
      setHistory((old) => highlighted && !old.some(({ id }) => id === incoming.id || id === item.old_message_id) ? old
        : [incoming, ...old.filter((previous) => previous.id !== incoming.id && previous.id !== item.old_message_id)]
          .sort((a, b) => b.date - a.date || b.id - a.id))
    } else if (item.chat_id === chatId && item['@type'] === 'updateDeleteMessages') {
      setHistory((old) => old.filter((message) => !item.message_ids?.includes(message.id)))
    } else if (item.chat_id === chatId && item['@type'] === 'updateMessageContent' && item.new_content) {
      const content = item.new_content
      setHistory((old) => old.map((message) => message.id === item.message_id ? { ...message, content } : message))
    } else if (item.chat_id === chatId && item['@type'] === 'updateMessageInteractionInfo') {
      setHistory((old) => old.map((message) => message.id === item.message_id ? { ...message, interaction_info: item.interaction_info } : message))
    } else if (item.chat_id === chatId && item['@type'] === 'updateMessageIsPinned') {
      setHistory((old) => old.map((message) => message.id === item.message_id ? { ...message, is_pinned: item.is_pinned } : message))
    } else if (item.chat_id === chatId && item['@type'] === 'updateChatNotificationSettings' && item.notification_settings) {
      const settings = item.notification_settings
      const muteFor = settings.mute_for ?? 0
      setChat((prior) => prior && prior.id === chatId ? { ...prior, notification_settings: settings } : prior)
      setChatInfo((prior) => prior && prior.id === chatId ? { ...prior, muted: muteFor > 0, mute_for: muteFor } : prior)
    } else if (item.chat_id === chatId && item['@type'] === 'updateChatAction') {
      const actionType = item.action?.['@type'] ?? ''
      window.clearTimeout(typingTimer.current)
      if (actionType === 'chatActionCancel' || !CHAT_ACTIONS[actionType]) {
        setTypingText('')
      } else {
        setTypingText(CHAT_ACTIONS[actionType])
        typingTimer.current = window.setTimeout(() => setTypingText(''), 6000)
      }
    }
    if (item.chat_id === chatId && ['updateMessageIsPinned', 'updateDeleteMessages', 'updateMessageContent'].includes(item['@type'])) {
      setPinRevision((value) => value + 1)
    }
    return item['@type']
  })
  const refreshChats = useEffectEvent(() => { if (connected) setChatListRevision((value) => value + 1) })
  const refreshFolders = useEffectEvent(() => { if (connected) void loadFolders() })
  const resetView = useEffectEvent(() => {
    if (connected) {
      setChatListRevision((value) => value + 1)
      setPinRevision((value) => value + 1)
      void loadHistory()
      void cloud.entry?.refresh()
    }
  })
  useEffect(() => {
    const stream = new EventSource(`/api${path}/events`)
    let timer: number | undefined
    stream.addEventListener('state', (event: MessageEvent<string>) => {
      const update = JSON.parse(event.data) as Partial<Account>
      connectionView.current += 1
      setState((prior) => ({ ...prior, ...update }))
    })
    stream.addEventListener('telegram', (event: MessageEvent<string>) => {
      const kind = onTelegram(event.data)
      if (['updateNewMessage', 'updateChatLastMessage', 'updateChatPosition', 'updateChatDraftMessage', 'updateChatIsMarkedAsUnread'].includes(kind)) {
        window.clearTimeout(timer)
        timer = window.setTimeout(refreshChats, 200)
      }
      if (kind === 'updateChatFolders') refreshFolders()
    })
    stream.addEventListener('reset', resetView)
    return () => { stream.close(); window.clearTimeout(timer) }
  }, [path])

  function selectChat(next: Chat, message: Message | null = null, topic: number | null = null, text = '') {
    if (next.id === chatId && topic === topicId && !message && !text) { setMobileChat(true); return }
    resetComposer()
    setChat(next)
    setMobileChat(true)
    setHistory(message ? [message] : [])
    setSenders({})
    setShowScrollBottom(false)
    setTypingText('')
    setAttachSheet(false)
    window.clearTimeout(typingTimer.current)
    setHighlighted(message)
    setOlder(null)
    setSponsored([])
    setTopicId(topic)
    if (next.id !== chatId) setTopics(null)
    setSearchText('')
    setGlobalResults(null)
    if (text) void findDraft(draftEntries, draftPath(path, next.id, topic))?.seed(text)
  }

  function resetComposer() {
    chatView.current += 1
    setBotStart(null)
    setPinTarget(null)
    setEditing(null)
    setMarkupPreview(null)
    chooseAttachment(null)
    setSchedule(false)
    setPoll(false)
    setExtra(false)
    setReactionPicker(null)
    setClosePoll(null)
    setSelection(null)
    setBatch(null)
    batchOperation.current = null
  }

  function jumpToPin(message: Message) {
    setSearchText('')
    setHistorySearch(false)
    setHighlighted({ ...message })
  }

  async function updateMessagePin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!pinTarget || changingPin) return
    const fields = new FormData(event.currentTarget)
    const pinned = !pinTarget.is_pinned
    const target = pinTarget
    const view = chatView.current
    setChangingPin(true)
    setPinError('')
    try {
      await api(`${path}/chats/${target.chat_id}/messages/${target.id}/pinned`, {
        method: 'PUT', body: JSON.stringify({
          pinned, notify_members: fields.has('notify_members'), only_for_self: fields.has('only_for_self'),
        }),
      })
      if (chatView.current === view) {
        setHistory((old) => old.map((message) => message.id === target.id ? { ...message, is_pinned: pinned } : message))
        setPinRevision((value) => value + 1)
        setPinTarget(null)
      }
    } catch (error) {
      if (chatView.current === view) setPinError(errorText(error))
    }
    finally { setChangingPin(false) }
  }

  function toggleInfoSidebar() {
    setShowInfo((prior) => {
      const next = !prior
      try { localStorage.setItem(CHAT_INFO_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  async function toggleChatMute(targetId: number, muted: boolean) {
    setMutingChat(true)
    try {
      const result = await api<{ muted: boolean; mute_for: number }>(`${path}/chats/${targetId}/mute`, {
        method: 'PUT', body: JSON.stringify({ muted }),
      })
      const settings = { mute_for: result.mute_for, use_default_mute_for: false }
      setChats((list) => list.map((item) => item.id === targetId ? { ...item, notification_settings: settings } : item))
      setChat((prior) => prior && prior.id === targetId ? { ...prior, notification_settings: settings } : prior)
      setChatInfo((prior) => prior && prior.id === targetId ? { ...prior, muted: result.muted, mute_for: result.mute_for } : prior)
      notify(result.muted ? '已静音此对话' : '已开启此对话通知')
    } catch (error) { notify(errorText(error), 'error') }
    finally { setMutingChat(false) }
  }

  async function runConversationAction(target: Chat, action: ConversationAction, position?: ChatPosition) {
    if (action === 'scheduled') { setScheduledChat(target); return }
    if (action === 'mute' || action === 'unmute') { await toggleChatMute(target.id, action === 'mute'); return }
    try {
      if (action === 'pin' && position) {
        await api(`${path}/chats/${target.id}/pinned`, { method: 'PUT', body: JSON.stringify({
          pinned: !position.is_pinned, archived: position.list['@type'] === 'chatListArchive',
          folder: position.list.chat_folder_id ?? null,
        }) })
      } else {
        await post(`${path}/actions/${action}`, { chat_id: target.id, values: {} })
      }
      setChatListRevision((value) => value + 1)
    } catch (error) { notify(errorText(error), 'error') }
  }

  function changeComposer(value: { text?: string; format?: 'plain' | 'markdown' }) {
    if (editing) setEditing({ ...editing, ...value })
    else cloud.entry?.change(value)
    setMarkupPreview(null)
    operation.current = null
  }

  function beginReply(message: Message) {
    if (!chat || sending) return
    const messageTopic = message.topic_id?.forum_topic_id ?? null
    if (chat.view_as_topics && messageTopic && messageTopic !== topicId) {
      selectChat(chat, message, messageTopic)
      void findDraft(draftEntries, draftPath(path, chat.id, messageTopic))?.replyTo(message.id)
    } else {
      setEditing(null)
      void cloud.entry?.replyTo(message.id)
      operation.current = null
      setMarkupPreview(null)
    }
  }

  useEffect(() => () => window.clearTimeout(typingTimer.current), [])

  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [draft, chatId])

  useEffect(() => {
    if (!connected || !chatId) return
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        if (document.querySelector('dialog[open]')) return
        event.preventDefault()
        setHistorySearch(true)
        return
      }
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
        if (drawerOpen) { setDrawerOpen(false); return }
        if (attachSheet) { setAttachSheet(false); return }
        if (historySearch) { setHistorySearch(false); setSearchText(''); return }
        if (editing) { setEditing(null); setMarkupPreview(null); return }
        if (replyId) { cloud.entry?.change({ reply_id: null }); return }
        if (showInfo) { toggleInfoSidebar(); return }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [attachSheet, chatId, cloud.entry, connected, drawerOpen, editing, historySearch, replyId, showInfo])

  async function send(event?: FormEvent, silentSend = false) {
    event?.preventDefault()
    if (sending || !chatId || (!editing && (draftUnavailable || cloud.view.awaitingSend))
        || (!draft.trim() && !attachment && !editing?.caption) || (schedule && !sendAt)) return
    setSending(true)
    setChatError('')
    const activeView = chatView.current
    const payloadKey = JSON.stringify([draft, format, replyId, media, schedule ? sendAt : null, clip ? [clipStart, clipEnd] : null, silentSend])
    if (operationPayload.current !== payloadKey) operation.current = null
    operationPayload.current = payloadKey
    const operationId = operation.current ??= crypto.randomUUID()
    const mark = cloud.entry?.sendMark()
    sendResults.current.clear()
    let submitted = false
    try {
      if (editing) {
        const revised = await patch<Message>(`${path}/chats/${chatId}/messages/${editing.message.id}`, {
          text: draft, format, caption: editing.caption, caption_above: editing.message.content.show_caption_above_media ?? false,
        })
        if (chatView.current === activeView) setHistory((old) => old.map((item) => item.id === revised.id ? revised : item))
      } else {
        let uploadId = uploaded.current
        if (attachment && !uploadId) {
          const identity = uploadIdentity.current ?? crypto.randomUUID()
          uploadIdentity.current = identity
          await uploadAttachment(path, identity, attachment, (value) => { if (chatView.current === activeView) setProgress(value) })
          uploadId = identity
          if (chatView.current === activeView) uploaded.current = identity
        }
        const result = await post<{ message: Message; operation: string }>(`${path}/chats/${chatId}/messages`, {
          text: draft, format, operation_id: operationId, reply_id: replyId, upload_id: uploadId, media, preserve_draft: true,
          silent: silentSend,
          send_at: schedule && sendAt ? Math.floor(new Date(sendAt).getTime() / 1000) : null, forum_topic: topicId,
          clip_start: clip ? Number(clipStart) : 0, clip_end: clip && clipEnd ? Number(clipEnd) : null,
        })
        if (result.operation === 'sent') cloud.entry?.clearAfterSend(mark)
        submitted = result.operation === 'submitted'
        if (submitted) {
          cloud.entry?.awaitSend(result.message.id, mark)
          const early = sendResults.current.get(result.message.id)
          if (early === undefined) pendingOperation.current = { message: result.message.id, id: operationId }
          else { cloud.entry?.finishSend(result.message.id, early); submitted = false }
        }
        if (schedule) notify('消息已安排发送')
        else if (chatView.current === activeView) setHistory((old) => [result.message, ...old.filter((item) => item.id !== result.message.id)])
      }
      if (chatView.current !== activeView) return
      setMarkupPreview(null)
      setEditing(null)
      chooseAttachment(null)
      setSchedule(false)
      operation.current = submitted ? operationId : null
      requestAnimationFrame(() => { const list = messagesRef.current; if (list) list.scrollTop = list.scrollHeight })
    } catch (error) {
      if (chatView.current === activeView) setChatError(errorText(error))
      else notify(errorText(error), 'error')
    }
    finally { setSending(false) }
  }

  function chooseAttachment(file: File | null, kind: MediaType = 'document') {
    setAttachment(file)
    setMedia(kind)
    setProgress(null)
    setClip(false)
    setClipStart('')
    setClipEnd('')
    uploaded.current = null
    uploadIdentity.current = null
    operation.current = null
  }

  async function openExternal(url: string, allowMiniWrite = false) {
    try {
      const result = await post<LinkResult>(`${path}/links/resolve`, { url })
      if (result.kind === 'external') setWeb(await post<WebPage>(`${path}/web`, { url }))
      else if (result.kind === 'chat') { setWeb(null); selectChat(result.chat, null, null, result.draft) }
      else if (result.kind === 'bot_start') {
        setWeb(null)
        selectChat(result.chat)
        setBotStart({ chatId: result.chat.id, url, operationId: crypto.randomUUID() })
      }
      else if (result.kind === 'message') { setWeb(null); selectChat(result.chat, result.message, result.topic) }
      else if (result.kind === 'profile') setProfile(result.chat)
      else if (result.kind === 'invite') setInvite({ url, ...result })
      else if (result.kind === 'invoice') setInvoice({ slug: result.slug })
      else if (result.kind === 'mini' && result.bot_user_id) {
        setWeb(await post<WebPage>(`${path}/mini-app`, { bot_user_id: result.bot_user_id, short_name: result.short_name,
          start_parameter: result.start_parameter, chat_id: chatId ?? 0, write_access: allowMiniWrite }))
      } else notify('当前客户端暂未提供此链接类型的操作。', 'error')
      setLink(null)
    } catch (error) { notify(errorText(error), 'error') }
  }
  async function startLinkedBot() {
    if (!botStart || botStart.chatId !== chatId || startingBot) return
    const activeView = chatView.current
    setStartingBot(true)
    try {
      const { message } = await post<{ message: Message }>(`${path}/links/start-bot`, {
        url: botStart.url, chat_id: botStart.chatId, operation_id: botStart.operationId,
      })
      if (chatView.current === activeView) {
        setHistory((old) => [message, ...old.filter((item) => item.id !== message.id)])
        setBotStart((prior) => prior === botStart ? null : prior)
      }
    } catch (error) { notify(errorText(error), 'error') }
    finally { setStartingBot(false) }
  }
  async function beginEdit(message: Message) {
    const activeView = chatView.current
    const caption = canEditCaption(message.content)
    try {
      const value = caption ? message.content.caption : message.content.text
      const rich = Boolean(value?.entities?.length)
      const result = rich ? await api<{ text: string }>(`${path}/chats/${message.chat_id}/messages/${message.id}/markdown`)
        : { text: value?.text ?? '' }
      if (chatView.current !== activeView) return
      setEditing({ message, text: result.text, format: rich ? 'markdown' : 'plain', caption })
      chooseAttachment(null)
      setSchedule(false)
      setMarkupPreview(null)
      operation.current = null
    } catch (error) { notify(errorText(error), 'error') }
  }
  function toggleMessage(id: number) {
    setSelection((old) => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else if (next.size < 100) next.add(id)
      return next
    })
    batchOperation.current = null
  }
  async function submitBatch(target?: number, revoke = false) {
    if (!selection?.size || !chatId || !batch || sending) return
    setSending(true)
    batchOperation.current ??= crypto.randomUUID()
    try {
      const result = await post<{ deleted?: number[]; submitted?: number; requested?: number }>(`${path}/chats/${chatId}/message-selection`, {
        action: batch, message_ids: [...selection], operation_id: batchOperation.current, target_chat_id: target, revoke,
      })
      if (result.deleted) setHistory((old) => old.filter((message) => !result.deleted!.includes(message.id)))
      if (result.submitted !== undefined) notify(`已提交 ${result.submitted} / ${result.requested} 条消息`)
      setSelection(null)
      setBatch(null)
      batchOperation.current = null
    } catch (error) { notify(errorText(error), 'error') }
    finally { setSending(false) }
  }
  async function searchAll(event: FormEvent) {
    event.preventDefault()
    if (!chatSearch.trim()) return
    try {
      const result = await api<{ messages: Message[]; chat_titles?: Record<string, string> }>(`${path}/search?query=${encodeURIComponent(chatSearch)}`)
      setGlobalResults(result.messages)
      setGlobalNames(result.chat_titles ?? {})
    }
    catch (error) { notify(errorText(error), 'error') }
  }
  async function searchResult(message: Message) {
    try { selectChat(await api<Chat>(`${path}/chats/${message.chat_id}`), message, message.topic_id?.forum_topic_id ?? null) }
    catch (error) { notify(errorText(error), 'error') }
  }
  async function openQuotedMessage(message: Message) {
    const target = message.reply_to?.message_id
    if (!target) return
    const targetChat = message.reply_to?.chat_id || message.chat_id
    const view = chatView.current
    try {
      const original = (targetChat === chatId ? historyById.get(target) : null)
        ?? await api<Message>(`${path}/chats/${targetChat}/messages/${target}`)
      if (chatView.current !== view) return
      if (targetChat === chatId && (!topicId || original.topic_id?.forum_topic_id === topicId)) {
        jumpToPin(original)
      } else {
        await searchResult(original)
      }
    } catch (error) { notify(errorText(error), 'error') }
  }
  async function botButton(message: Message, row: number, column: number, grant = false, writeAccess = false) {
    const button = message.reply_markup?.rows?.[row]?.[column]?.type
    if (button?.['@type'] === 'inlineKeyboardButtonTypeUrl' && button.url) {
      setLink(button.url)
      return
    }
    const activeView = chatView.current
    try {
      const result = await post<{ message?: Message; web?: WebPage; invoice?: InvoiceSource; answer?: { text?: string; url?: string }; login?: { domain: string; request_write_access: boolean } }>(
        `${path}/chats/${message.chat_id}/messages/${message.id}/button`, {
          row, column, operation_id: crypto.randomUUID(), authorize_login: grant, write_access: writeAccess,
        },
      )
      const sent = result.message
      if (sent && chatView.current === activeView) setHistory((old) => [sent, ...old.filter((item) => item.id !== sent.id)])
      if (result.web) setWeb(result.web)
      if (result.invoice) setInvoice(result.invoice)
      if (result.answer?.text) notify(result.answer.text)
      if (result.answer?.url) setLink(result.answer.url)
      setBotLogin(result.login ? { ...result.login, message, row, column } : null)
    } catch (error) { notify(errorText(error), 'error') }
  }
  async function sendCommand(command: string) {
    if (!chatId || !connected || flooded) return
    const activeView = chatView.current
    const key = `${chatId}:${topicId ?? ''}:${command}`
    if (pendingCommands.current.has(key)) return
    pendingCommands.current.add(key)
    try {
      const { message } = await post<{ message: Message }>(`${path}/chats/${chatId}/messages`, {
        text: command, operation_id: crypto.randomUUID(), preserve_draft: true, forum_topic: topicId,
      })
      if (chatView.current === activeView) {
        setHistory((old) => [message, ...old.filter((item) => item.id !== message.id)])
        requestAnimationFrame(() => {
          if (messagesRef.current) messagesRef.current.scrollTop = messagesRef.current.scrollHeight
        })
      }
    } catch (error) { notify(errorText(error), 'error') }
    finally { pendingCommands.current.delete(key) }
  }
  async function mutate(message: Message, kind: 'delete' | 'forward', argument?: number | boolean) {
    const url = `${path}/chats/${message.chat_id}/messages/${message.id}`
    try {
      if (kind === 'delete') {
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
  async function interact(message: Message, action: 'reaction' | 'vote' | 'stop-poll' | 'checklist-task', payload: object = {}) {
    const view = chatView.current
    try {
      await post(`${path}/chats/${message.chat_id}/messages/${message.id}/${action}`, payload)
      if (chatView.current === view) void loadHistory()
      return true
    } catch (error) { notify(errorText(error), 'error'); return false }
  }
  async function react(message: Message, emoji: string) {
    const current = history.find((item) => item.id === message.id) ?? message
    const remove = current.interaction_info?.reactions?.reactions?.some((item) => item.type.emoji === emoji && item.is_chosen) ?? false
    return interact(current, 'reaction', { emoji, remove })
  }
  const totalUnread = chats.reduce((sum, item) => sum + ((item.notification_settings?.mute_for ?? 0) > 0 ? 0 : item.unread_count || 0), 0)
  const chatMuted = chatInfo ? chatInfo.muted : (chat?.notification_settings?.mute_for ?? 0) > 0
  const isGroupChat = Boolean(chat && chat.type['@type'] !== 'chatTypePrivate' && chat.type['@type'] !== 'chatTypeSecretChat' && !channel)
  const chatSubtitle = typingText
    || (chatInfo?.member_count != null
      ? `${chatInfo.member_count.toLocaleString('zh-CN')} 位${chatInfo.is_channel ? '订阅者' : '成员'}`
      : chatInfo?.status_text || (chatInfo?.username ? `@${chatInfo.username}` : '')
        || (chat?.type['@type'] === 'chatTypeSecretChat' ? '秘密聊天' : channel ? '频道' : 'Telegram 对话'))
  const chronological = history.slice().reverse()
  const hasComposerContent = Boolean(draft.trim() || attachment || editing)
  function onMessagesScroll() {
    const el = messagesRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowScrollBottom(distanceFromBottom > 240)
    if (el.scrollTop < 110 && older && !loadingHistory) {
      void loadHistory(older)
    }
  }
  function scrollToBottom() {
    const el = messagesRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }
  async function openSavedMessages() {
    setDrawerOpen(false)
    try {
      const saved = await post<Chat>(`${path}/saved-messages`)
      setChats((old) => [saved, ...old.filter((item) => item.id !== saved.id)])
      selectChat(saved)
    } catch (error) { notify(errorText(error), 'error') }
  }
  function logoutSession() {
    void post<Account>(`${path}/auth`, { step: 'logout' })
      .then((value) => { setState(value); setAction(null); setDrawerOpen(false) })
      .catch((error: unknown) => notify(errorText(error), 'error'))
  }
  const flooded = (state.flood_until ?? 0) > Date.now() / 1000
  const fullscreenLabel = fullscreen ? '退出全屏' : '全屏对话'
  const fullscreenControl = <button type="button" className="icon-button" title={fullscreenLabel}
    aria-label={fullscreenLabel} aria-pressed={fullscreen} onClick={onToggleFullscreen}>
    {fullscreen ? <Minimize size={18} /> : <Maximize size={18} />}
  </button>
  const infoOpen = Boolean(connected && chat && showInfo)
  return <>
    <section className="page-title chat-title"><div><h1>Telegram 对话</h1><p>切换账号，在所选代理出口下收发消息。</p></div>
      <div className="chat-title-actions">
        <button className="button secondary" aria-pressed={state.diagnostics_enabled} disabled={changingDiagnostics} onClick={() => void toggleDiagnostics()}>
          <Terminal size={16} />{state.diagnostics_enabled ? '关闭实时日志' : '开启实时日志'}
        </button>
        <button className="button secondary" onClick={onAccountSettings}><Settings2 size={17} />账号设置</button>
      </div>
    </section>
    {state.diagnostics_enabled ? <ConnectionLog path={path} onClosed={closeDiagnostics} /> : null}
    <section className={`chat-shell panel${connected ? ' has-rail' : ''}${infoOpen ? ' has-info' : ''}${mobileChat ? ' mobile-open' : ''}${fullscreen ? ' chat-fullscreen' : ''}`}>
      {connected ? <nav className="tg-folder-rail" aria-label="聊天文件夹">
        <button type="button" className={`rail-button rail-menu${drawerOpen ? ' active' : ''}`} aria-label="Telegram 工具" aria-expanded={drawerOpen} title="主菜单与 Telegram 工具"
          onClick={() => setDrawerOpen((open) => !open)}>
          <Menu size={19} />
        </button>
        <span className="rail-divider" />
        <button type="button" className={`rail-button${!archived && !folder ? ' active' : ''}`}
          aria-pressed={!archived && !folder} title="全部对话"
          onClick={() => { setArchived(false); setFolder('') }}>
          <MessageCircle size={18} />
          <span>全部</span>
          {totalUnread > 0 ? <em className="rail-badge">{totalUnread > 99 ? '99+' : totalUnread}</em> : null}
        </button>
        {folders.map((item) => {
          const active = !archived && folder === String(item.id)
          const label = item.name.text.text
          return <button key={item.id} type="button" className={`rail-button${active ? ' active' : ''}`}
            aria-pressed={active} title={label}
            onClick={() => { setArchived(false); setFolder(String(item.id)) }}>
            <Folder size={18} />
            <span>{label}</span>
          </button>
        })}
        <button type="button" className={`rail-button${archived ? ' active' : ''}`}
          aria-pressed={archived} title="归档对话"
          onClick={() => { setArchived((value) => !value); setFolder('') }}>
          <Archive size={18} />
          <span>归档</span>
        </button>
        <div className="rail-bottom">
          <button type="button" className="rail-button" aria-label="我的故事" title="我的故事"
            onClick={() => setStoryLibrary({ label: account.name })}>
            <ImagePlus size={18} />
            <span>故事</span>
          </button>
        </div>
      </nav> : null}
      <aside className="chat-list">
        <div className="chat-identity"><Avatar name={account.name} circle /><div><label htmlFor="chat-account">当前账号</label>
          <select id="chat-account" value={account.id} onChange={(event) => onSelect(event.target.value)}>{accounts.map((candidate) =>
            <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}</select></div><StatusPill status={state.status} />
          <span className={connected && chat ? 'chat-list-fullscreen-mobile' : undefined}>{fullscreenControl}</span>
        </div>
        {connected ? <>
          <div className="chat-controls"><form className="search-field chat-search-pill" onSubmit={searchAll}><Search size={15} />
            <input aria-label="搜索对话" placeholder="搜索对话（回车搜索消息）" value={chatSearch} onChange={(event) => setChatSearch(event.target.value)} /></form>
            <button type="button" className="icon-button" title="发起新对话" aria-label="发起新对话"
              onClick={() => setAccountPanel('new_direct')}><SquarePen size={17} /></button></div>
          <div className="chat-list-scroll">{globalResults ? <>
            <div className="list-caption"><strong>消息搜索结果</strong><button className="icon-button" aria-label="关闭搜索结果" onClick={() => setGlobalResults(null)}><X size={16} /></button></div>
            {globalResults.length ? globalResults.map((message) => <button className="chat-preview" key={`${message.chat_id}-${message.id}`}
              onClick={() => void searchResult(message)}><MessageCircle size={17} /><span><strong>{globalNames[message.chat_id] ?? chats.find((candidate) => candidate.id === message.chat_id)?.title ?? 'Telegram 对话'}</strong><small>{contentText(message.content)}</small></span></button>)
              : <p className="list-caption muted">没有匹配的消息。</p>}
          </> : chats.map((item) => <ConversationRow key={item.id} path={path} chat={item} selected={item.id === chatId}
            archived={archived} folder={folder} onOpen={() => selectChat(item)}
            onAction={(next, position) => void runConversationAction(item, next, position)} />)}
          {!globalResults && !chats.length ? <p className="list-caption muted">{archived ? '暂无归档对话' : '暂无匹配的对话'}</p> : null}
          {!globalResults && !query && chats.length >= limit && limit < 100 ? <button className="button secondary compact list-more" onClick={() => setLimit((old) => old + 25)}>加载更多对话</button> : null}</div>
          {state.egress?.ip ? <div className="chat-list-foot">
            <ExitValue route={state.egress} />
          </div> : null}
        </> : state.egress?.ip ? <div className="chat-list-foot"><ExitValue route={state.egress} /></div> : null}
      </aside>
      <div className="chat-main">
        {!connected ? <TelegramLogin account={{ ...state, gateway_id: account.gateway_id, proxy_node_id: account.proxy_node_id }} path={path} connecting={connecting} error={connectError} onConnect={connect}
          onSettings={onAccountSettings} onUpdate={setState} /> : chat ? <>
          <div className="chat-heading"><button className="icon-button mobile-back" onClick={() => setMobileChat(false)} aria-label="返回对话列表"><ArrowLeft size={19} /></button>
            <button type="button" className="chat-heading-trigger" onClick={toggleInfoSidebar} title="展开或收起右侧对话信息">
              <ChatAvatar path={path} name={chat.title} fileId={chatInfo?.photo_file_id ?? chat.photo?.small?.id} size="sm" />
              <div className="chat-heading-name"><h2>{chat.title}</h2><span>{chatSubtitle}</span></div>
            </button>
            <div className="chat-heading-actions">
              {chat.view_as_topics ? <button className="button secondary compact" onClick={() => {
                void post<{ topics: { info: { forum_topic_id: number; name: string } }[] }>(`${path}/actions/forums`, { chat_id: chatId, values: { query: '' } })
                  .then((result) => setTopics(result.topics ?? [])).catch((error: unknown) => notify(errorText(error), 'error'))
              }}>话题</button> : null}
              <button className="icon-button" aria-label="搜索当前对话" title="搜索当前对话" onClick={() => { setHistorySearch((value) => !value); setSearchText('') }}><Search size={18} /></button>
              <button className={`icon-button${showInfo ? ' pressed' : ''}`} aria-label="对话信息栏" aria-pressed={showInfo} title="对话信息栏"
                onClick={toggleInfoSidebar}><PanelRight size={18} /></button>
              {fullscreenControl}
              <button type="button" className="icon-button" aria-label="更多对话操作" title="更多对话操作" onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                openContextMenu(headerMenuRef.current, rect.right - 170, rect.bottom + 4)
              }}><Ellipsis size={20} /></button>
              <div ref={headerMenuRef} popover="auto" className="action-popover" aria-label="更多对话操作">
                <button type="button" disabled={mutingChat} onClick={() => { headerMenuRef.current?.hidePopover(); void toggleChatMute(chat.id, !chatMuted) }}>
                  {chatMuted ? <Bell size={15} /> : <BellOff size={15} />}{chatMuted ? '取消静音' : '静音对话'}
                </button>
                <button type="button" onClick={() => { headerMenuRef.current?.hidePopover(); setSelection(selection ? null : new Set()); batchOperation.current = null }}>
                  <ListChecks size={15} />{selection ? '退出批量选择' : '批量选择消息'}
                </button>
                {chat.type['@type'] !== 'chatTypeSecretChat' ? <button type="button" onClick={() => { headerMenuRef.current?.hidePopover(); setScheduledChat(chat) }}>
                  <Clock3 size={15} />查看定时消息
                </button> : null}
                {chat.type['@type'] !== 'chatTypeSecretChat' ? <button type="button" onClick={() => { headerMenuRef.current?.hidePopover(); setStoryLibrary({ label: chat.title, id: chat.id }) }}>
                  <ImagePlus size={15} />查看对话故事
                </button> : null}
                <button type="button" onClick={() => { headerMenuRef.current?.hidePopover(); setInitialAction(undefined); setAction('chat') }}>
                  <Settings2 size={15} />全部管理工具
                </button>
              </div>
            </div></div>
          {topics ? <div className="chat-search"><select aria-label="切换话题" value={topicId ?? ''} onChange={(event) => {
            const next = Number(event.target.value) || null
            if (next === topicId) return
            resetComposer(); setTopicId(next); setHistory([]); setHighlighted(null); setOlder(null)
          }}>
            <option value="">全部话题</option>{topics.map(({ info }) => <option key={info.forum_topic_id} value={info.forum_topic_id}>{info.name}</option>)}</select></div> : null}
          {chat.type['@type'] !== 'chatTypeSecretChat' ? <PinnedMessages key={`${chat.id}:${topicId ?? ''}`}
            path={path} chatId={chat.id} topic={topicId} revision={pinRevision} onJump={jumpToPin} /> : null}
          {historySearch ? <div className="chat-search"><label className="search-field"><Search size={15} /><input autoFocus aria-label="关键词" placeholder="输入关键词" value={searchText}
            onChange={(event) => setSearchText(event.target.value)} /></label></div> : null}
          <div className="messages-wrap">
            <div className="messages" ref={messagesRef} onScroll={onMessagesScroll}><div className="message-stack">
              {highlighted ? <button className="button secondary compact history-more" onClick={() => setHighlighted(null)}>返回最新消息</button> : null}
              {older && loadingHistory ? <p className="history-loading" role="status">正在加载更早消息…</p>
                : older && !loadingHistory ? <button type="button" className="history-load-more" onClick={() => void loadHistory(older)}>加载更早消息</button> : null}
              {!history.length ? <Empty title={loadingHistory ? '正在加载消息…' : '没有消息'} /> : null}
              {chronological.map((message, index) => {
                const prev = chronological[index - 1]
                const next = chronological[index + 1]
                const dayKey = messageDayKey(message.date)
                const prevDayKey = prev ? messageDayKey(prev.date) : null
                const showDay = dayKey !== prevDayKey
                const currentSender = senderKey(message)
                const samePrev = !showDay && Boolean(prev && prev.is_outgoing === message.is_outgoing && senderKey(prev) === currentSender && Math.abs(message.date - prev.date) < 300)
                const nextDayKey = next ? messageDayKey(next.date) : null
                const sameNext = Boolean(next && nextDayKey === dayKey && next.is_outgoing === message.is_outgoing && senderKey(next) === currentSender && Math.abs(next.date - message.date) < 300)
                const sender = currentSender ? senders[currentSender] : undefined
                return <Fragment key={message.id}>
                  {showDay ? <div className="message-day-divider"><span>{messageDayLabel(message.date)}</span></div> : null}
                  <MessageBubble path={path} message={message}
                    sender={sender}
                    showSender={isGroupChat && !message.is_outgoing && !samePrev}
                    showAvatar={isGroupChat && !message.is_outgoing && !sameNext}
                    grouped={samePrev}
                    selected={selection?.has(message.id)} highlighted={highlighted?.id === message.id}
                    onSelect={() => toggleMessage(message.id)} onInfo={() => setMessageInfo(message)}
                    onLink={setLink} onCommand={selection || flooded ? undefined : (command) => void sendCommand(command)}
                    onInvoice={setInvoice} onBot={(row, column) => void botButton(message, row, column)}
                    onReply={() => beginReply(message)}
                    replyPreview={message.reply_to?.message_id && (!message.reply_to.chat_id || message.reply_to.chat_id === message.chat_id)
                      && historyById.get(message.reply_to.message_id) ? contentText(historyById.get(message.reply_to.message_id)!.content) : undefined}
                    onQuotedReply={message.reply_to?.message_id ? () => void openQuotedMessage(message) : undefined}
                    onEdit={() => void beginEdit(message)}
                    onReact={(emoji) => void react(message, emoji)} onReactionPicker={() => setReactionPicker(message)}
                    onForward={() => setForward(message)} onDelete={() => setDeleteTarget(message)}
                    onPin={chat.type['@type'] !== 'chatTypeSecretChat' ? () => { setPinError(''); setPinTarget(message) } : undefined}
                    onVote={(options) => { void interact(message, 'vote', { option_ids: options }) }} onStopPoll={() => setClosePoll(message)}
                    onChecklist={(task, done) => { void interact(message, 'checklist-task', { task_id: task, done }) }} />
                </Fragment>
              })}
              {sponsored.map((item) => <SponsoredCard key={item.message_id} path={path} chatId={chat.id} item={item} onLink={setLink} />)}
            </div></div>
            {showScrollBottom ? <button type="button" className="scroll-bottom-fab" aria-label="回到底部" title="回到底部"
              onClick={scrollToBottom}><ArrowDown size={19} /></button> : null}
          </div>
          <div className="compose">
            {botStart && botStart.chatId === chatId ? <div className="draft-anchor">
              <span>启动链接中的机器人</span>
              <button type="button" className="button primary compact" onClick={() => void startLinkedBot()} disabled={startingBot || flooded}>
                {startingBot ? '正在启动…' : '启动机器人'}
              </button>
              <button type="button" className="icon-button" aria-label="取消启动机器人" onClick={() => setBotStart(null)}><X size={16} /></button>
            </div> : null}
            <Err message={chatError} />{flooded ? <p className="state-note">Telegram 要求等待至 {dateLabel(state.flood_until ?? 0)}。</p> : null}
            {selection ? <div className="draft-anchor"><span>已选 {selection.size} 条</span>
              <button className="button secondary compact" disabled={!selection.size} onClick={() => setBatch('forward')}>转发所选</button>
              <button className="button secondary compact" disabled={!selection.size} onClick={() => setBatch('delete')}>删除所选</button>
              <button className="icon-button" aria-label="退出消息选择" onClick={() => setSelection(null)}><X size={16} /></button></div> : null}
            {editing || replyId ? <div className="draft-anchor"><span>{editing
              ? `${editing.caption ? '编辑媒体说明' : '编辑'} · ${contentText(editing.message.content).slice(0, 75)}`
              : `回复 · ${reply ? contentText(reply.content).slice(0, 75) : '原消息'}`}</span>
              <button className="icon-button" aria-label="取消回复或编辑" disabled={sending} onClick={() => {
                if (editing) setEditing(null)
                else cloud.entry?.change({ reply_id: null })
                operation.current = null; setMarkupPreview(null)
              }}><X size={16} /></button></div> : null}
            {cloud.view.loaded && cloud.view.awaitingSend ? <p className="draft-status" role="status">等待 Telegram 确认发送</p> : null}
            {cloud.view.status === 'conflict' ? <div className="draft-anchor draft-warning"><span role="status">云草稿已在另一处修改</span>
              <button className="button secondary compact" onClick={() => { cloud.entry?.resolve(false); setMarkupPreview(null); operation.current = null }}>使用云端</button>
              <button className="button secondary compact" onClick={() => cloud.entry?.resolve(true)}>保留本页</button></div>
              : cloud.view.status === 'failed' ? <div className="draft-anchor draft-warning">
                <span role="status">{cloud.view.loaded ? '云草稿保存失败' : '云草稿读取失败'} · {cloud.view.error}</span>
                <button className="button secondary compact" onClick={() => {
                  if (cloud.view.loaded) void cloud.entry?.flush()
                  else void cloud.entry?.refresh()
                }}>重试</button></div>
              : cloud.view.unsupported ? <div className="draft-anchor draft-warning"><span role="status">当前云草稿包含网页无法编辑的内容</span>
                <button className="button secondary compact" onClick={() => cloud.entry?.discardUnsupported()}>清除云草稿</button></div>
              : !editing && (cloud.view.status !== 'ready' || draft || replyId) ? <p className="draft-status" role="status">{
                cloud.view.status === 'loading' ? '正在读取云草稿…' : cloud.view.status === 'saving' ? '正在保存云草稿…' : '云草稿已保存'
              }</p> : null}
            {attachment ? <div className="draft-anchor"><span><Paperclip size={15} />{attachment.name}</span>
              {progress !== null ? <progress className="upload-progress" aria-label="文件上传进度" value={progress} max="100" /> : null}
              <select aria-label="附件发送类型" value={media} disabled={sending} onChange={(event) => { setMedia(event.target.value as MediaType); setClip(false); operation.current = null }}>
                <option value="document">文件</option><option value="photo">图片</option><option value="video">视频</option><option value="audio">音频</option><option value="voice">语音消息</option>
              </select>
              {media === 'photo' && /^image\/(?:jpeg|png|webp)$/.test(attachment.type) ? <button className="button secondary compact"
                disabled={sending} onClick={() => setCrop(true)}>裁剪</button> : null}
              {media === 'audio' || media === 'video' || media === 'voice' ? <button className="button secondary compact"
                disabled={sending} onClick={() => { setClip(!clip); operation.current = null }}>截取</button> : null}
              <button className="icon-button" aria-label="移除附件" disabled={sending} onClick={() => chooseAttachment(null)}><X size={16} /></button></div> : null}
            {clip ? <div className="draft-anchor"><label>开始（秒） <input type="number" min="0" step="0.1" value={clipStart}
              disabled={sending} onChange={(event) => { setClipStart(event.target.value); operation.current = null }} /></label>
              <label>结束（秒） <input type="number" min="0.1" step="0.1" value={clipEnd}
                disabled={sending} onChange={(event) => { setClipEnd(event.target.value); operation.current = null }} /></label></div> : null}
            {schedule ? <label className="schedule-line">定时发送 <input type="datetime-local" aria-label="定时发送时间" value={sendAt} onChange={(event) => setSendAt(event.target.value)} />
              <button className="icon-button" aria-label="取消定时发送" onClick={() => setSchedule(false)}><X size={15} /></button></label> : null}
            {format === 'markdown' ? <div className="draft-anchor">
              <span>Markdown · **粗体**　__斜体__　||剧透||</span>
              <button className="button secondary compact" type="button" disabled={!draft.trim()} onClick={() => {
                void post<FormattedText>(`${path}/formatted-text`, { text: draft, format })
                  .then(setMarkupPreview).catch((error: unknown) => setChatError(errorText(error)))
              }}>预览</button>
            </div> : null}
            {markupPreview ? <div className="message-text markup-preview"><RichText value={markupPreview} onLink={setLink} path={path} /></div> : null}
            {chatInfo && chatInfo.is_member === false && (chatInfo.kind === 'chatTypeSupergroup' || chatInfo.kind === 'chatTypeBasicGroup') ? (
              <div className="join-chat-bar">
                <span>正在预览{channel ? '公开频道' : '公开群组'}「{chat.title}」</span>
                <button type="button" className="button primary compact" disabled={joiningChat} onClick={() => void joinCurrentChat()}>
                  <UserPlus size={15} />{joiningChat ? '加入中…' : channel ? '加入频道' : '加入群组'}
                </button>
              </div>
            ) : null}
            {inlineBot ? (
              <div className="inline-bot-strip" role="region" aria-label={`@${inlineBot.bot} 内联结果`}>
                <div className="inline-bot-header">
                  <strong>@{inlineBot.bot}</strong>
                  <span>{inlineBot.loading ? '正在查询…' : inlineBot.results.length ? `${inlineBot.results.length} 条结果，点击发送` : '无匹配结果'}</span>
                  {inlineBot.next_offset && !inlineBot.loading ? (
                    <button type="button" className="button secondary compact" onClick={() => void loadMoreInline()}>下一页</button>
                  ) : null}
                  <button type="button" className="icon-button" aria-label="关闭内联结果" onClick={() => setInlineBot(null)}><X size={15} /></button>
                </div>
                {inlineBot.results.length ? (
                  <div className="inline-bot-results">
                    {inlineBot.results.map((item) => {
                      const file = item.thumbnail?.file ?? item.animation?.thumbnail?.file ?? item.video?.thumbnail?.file ?? item.photo?.sizes[0]?.photo
                      return (
                        <button key={item.id} type="button" className="inline-bot-card" disabled={sendingInline}
                          onClick={() => void sendInlineResult(item)}>
                          {file ? <img src={`/api${path}/files/${file.id}?inline=true`} alt="" loading="lazy" /> : null}
                          <span>
                            <strong>{item.title || item.description || item.url || '发送结果'}</strong>
                            {item.title && item.description ? <small>{item.description}</small> : null}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
            <form className={`compose-form${hasComposerContent ? ' has-content' : ''}`} onSubmit={(event) => void send(event)}>
              <input ref={fileInput} className="sr-only" type="file" tabIndex={-1} disabled={sending || Boolean(editing) || draftUnavailable} onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) {
                  chooseAttachment(file, file.type.startsWith('image/') ? 'photo' : file.type.startsWith('video/') ? 'video'
                    : file.type.startsWith('audio/') ? 'audio' : 'document')
                }
                event.target.value = ''
              }} />
              <button className="icon-button compose-desktop-only" title="添加附件" aria-label="添加附件" type="button" onClick={() => fileInput.current?.click()} disabled={sending || Boolean(editing) || draftUnavailable}><Paperclip size={19} /></button>
              <button className="icon-button compose-mobile-only" title="附件与更多发送选项" aria-label="附件与更多发送选项" type="button"
                aria-expanded={attachSheet} onClick={() => setAttachSheet((v) => !v)} disabled={sending}><Paperclip size={19} /></button>
              <button className="icon-button compose-desktop-only" title="创建投票" aria-label="创建投票" type="button" disabled={sending || flooded || Boolean(editing)} onClick={() => setPoll(true)}><ChartNoAxesColumn size={17} /></button>
              <button className="icon-button compose-desktop-only" title="更多消息类型" aria-label="更多消息类型" type="button" disabled={sending || flooded || Boolean(editing)} onClick={() => setExtra(true)}><Plus size={18} /></button>
              <div className="compose-input-pill">
                <textarea ref={composerRef} aria-label="消息" rows={1} maxLength={4096} placeholder="输入消息…"
                  title="Enter 发送，Shift+Enter 换行" value={draft}
                  disabled={sending || (!editing && draftUnavailable)}
                  onChange={(event) => changeComposer({ text: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      void send()
                    } else if (event.key === 'ArrowUp' && !draft && !editing && !attachment) {
                      const lastOwn = history.find((item) => item.is_outgoing && item.content['@type'] === 'messageText' && !item.sending_state)
                      if (lastOwn) {
                        event.preventDefault()
                        void beginEdit(lastOwn)
                      }
                    }
                  }} />
                <button className="icon-button" title="贴纸与 GIF" aria-label="贴纸与 GIF" type="button" onClick={() => setStickerPicker(true)}
                  disabled={sending || Boolean(editing) || draftUnavailable}><Smile size={18} /></button>
              </div>
              <button className="icon-button compose-desktop-only" title="定时发送" aria-label="定时发送" type="button" onClick={() => setSchedule((value) => !value)} disabled={Boolean(editing) || draftUnavailable}><Clock3 size={17} /></button>
              <button type="button" className="icon-button format-toggle compose-desktop-only" title="Markdown 格式" aria-label="Markdown 格式"
                disabled={sending || (!editing && draftUnavailable)} aria-pressed={format === 'markdown'} onClick={() => changeComposer({ format: format === 'plain' ? 'markdown' : 'plain' })}>Aa</button>
              <span className="compose-voice-slot">
                <VoiceButton key={`${chatId}:${topicId}`} disabled={sending || Boolean(editing) || draftUnavailable} onFile={(file) => chooseAttachment(file, 'voice')} onError={setChatError} />
              </span>
              <button className="button primary send-button" title="发送（右键可静默或定时发送）"
                onContextMenu={(event) => {
                  if (editing) return
                  event.preventDefault()
                  openContextMenu(sendMenuRef.current, event.clientX - 130, event.clientY - 84)
                }}
                disabled={sending || flooded || (!editing && (draftUnavailable || cloud.view.awaitingSend))
                  || (!draft.trim() && !attachment && !editing?.caption) || (schedule && !sendAt)}><Send size={16} /><span>{sending ? '提交中…' : editing ? '保存' : '发送'}</span></button>
              <div ref={sendMenuRef} popover="auto" className="action-popover" aria-label="发送方式">
                <button type="button" onClick={() => { sendMenuRef.current?.hidePopover(); void send(undefined, true) }}><BellOff size={15} />静默发送</button>
                <button type="button" onClick={() => { sendMenuRef.current?.hidePopover(); setSchedule(true) }}><Clock3 size={15} />定时发送</button>
              </div>
            </form>
            {attachSheet ? <>
              <div className="mobile-sheet-backdrop" onClick={() => setAttachSheet(false)} />
              <div className="mobile-attach-sheet" role="dialog" aria-label="附件与更多发送选项">
                <div className="mobile-sheet-handle" />
                <div className="mobile-sheet-grid">
                  <button type="button" className="mobile-sheet-tile" disabled={Boolean(editing) || draftUnavailable}
                    onClick={() => { setAttachSheet(false); fileInput.current?.click() }}><Paperclip size={20} /><span>相册/文件</span></button>
                  <button type="button" className="mobile-sheet-tile" disabled={flooded || Boolean(editing)}
                    onClick={() => { setAttachSheet(false); setPoll(true) }}><ChartNoAxesColumn size={20} /><span>创建投票</span></button>
                  <button type="button" className="mobile-sheet-tile" disabled={flooded || Boolean(editing)}
                    onClick={() => { setAttachSheet(false); setExtra(true) }}><Plus size={20} /><span>更多类型</span></button>
                  <button type="button" className="mobile-sheet-tile" disabled={Boolean(editing) || draftUnavailable}
                    onClick={() => { setAttachSheet(false); setSchedule((v) => !v) }}><Clock3 size={20} /><span>定时发送</span></button>
                  <button type="button" className={`mobile-sheet-tile${format === 'markdown' ? ' active' : ''}`} disabled={Boolean(editing) && !editing}
                    onClick={() => { changeComposer({ format: format === 'plain' ? 'markdown' : 'plain' }); setAttachSheet(false) }}><strong style={{ fontSize: 16 }}>Aa</strong><span>Markdown</span></button>
                  <button type="button" className="mobile-sheet-tile"
                    onClick={() => { setAttachSheet(false); setMini(true) }}><Globe2 size={20} /><span>小程序</span></button>
                  <button type="button" className="mobile-sheet-tile"
                    onClick={() => { setAttachSheet(false); setStory(true) }}><ImagePlus size={20} /><span>发布故事</span></button>
                  <button type="button" className="mobile-sheet-tile"
                    onClick={() => setAttachSheet(false)}><X size={20} /><span>关闭</span></button>
                </div>
              </div>
            </> : null}
          </div>
        </> : <div className="chat-placeholder"><Empty title="选择一个 Telegram 对话"><p>从左侧打开私聊、群组或频道。</p></Empty>
          <div className="placeholder-actions"><button className="button secondary" onClick={() => setAccountPanel('new_direct')}><Plus size={16} />发起对话</button>
            <button className="button secondary" onClick={() => setMini(true)}><Globe2 size={16} />打开小程序</button>
            <button className="button secondary" onClick={() => setStory(true)}><ImagePlus size={16} />发布故事</button></div></div>}
      </div>
      {infoOpen && chat ? <ChatInfoSidebar path={path} chat={chat} info={chatInfo} loading={loadingInfo} muting={mutingChat}
        onClose={toggleInfoSidebar}
        onToggleMute={(muted) => void toggleChatMute(chat.id, muted)}
        onOpenAction={(actionId) => { setInitialAction(actionId); setAction('chat') }}
        onScheduled={() => setScheduledChat(chat)}
        onJumpToMessage={(message) => jumpToPin(message)}
        onStory={() => setStoryLibrary({ label: chat.title, id: chat.id })}
        onMini={() => setMini(true)}
        onOpenDirectChat={(direct) => {
          setChats((old) => [direct, ...old.filter((item) => item.id !== direct.id)])
          selectChat(direct)
        }}
        onChatUpdated={(patch) => {
          if (patch.title) {
            setChat((prior) => prior && prior.id === chat.id ? { ...prior, title: patch.title! } : prior)
            setChats((old) => old.map((item) => item.id === chat.id ? { ...item, title: patch.title! } : item))
          }
          setChatInfo((prior) => prior ? {
            ...prior,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.description !== undefined ? { description: patch.description } : {}),
            ...(patch.autoDelete !== undefined ? { message_auto_delete_time: patch.autoDelete } : {}),
            ...(patch.inviteLink !== undefined ? { invite_link: patch.inviteLink } : {}),
          } : prior)
        }}
        onJoinedChat={() => {
          setChatInfo((prior) => prior ? { ...prior, is_member: true } : prior)
          setChatListRevision((value) => value + 1)
        }}
        onLeftChat={() => {
          const leftId = chat.id
          setChat(null)
          setChatInfo(null)
          setMobileChat(false)
          setChats((old) => old.filter((item) => item.id !== leftId))
          setChatListRevision((value) => value + 1)
        }}
        onSelectTopic={(next) => {
          resetComposer()
          setTopicId(next)
          setHistory([])
          setHighlighted(null)
          setOlder(null)
        }}
        notify={notify} /> : null}
      {connected && drawerOpen ? <TelegramDrawer
        account={state}
        accounts={accounts}
        diagnosticsEnabled={state.diagnostics_enabled}
        changingDiagnostics={changingDiagnostics}
        onClose={() => setDrawerOpen(false)}
        onSelectAccount={onSelect}
        onSavedMessages={() => void openSavedMessages()}
        onOpenPanel={(panel) => setAccountPanel(panel)}
        onOpenAction={(actionId) => { setInitialAction(actionId); setAction('account') }}
        onStoryLibrary={() => setStoryLibrary({ label: account.name })}
        onStory={() => setStory(true)}
        onMini={() => setMini(true)}
        onPurchase={() => setPurchase(true)}
        onAccountSettings={onAccountSettings}
        onToggleDiagnostics={() => void toggleDiagnostics()}
        onLogout={logoutSession} /> : null}
    </section>
    {pinTarget ? <Modal title={pinTarget.is_pinned ? '取消置顶消息' : '置顶消息'} onClose={() => { if (!changingPin) setPinTarget(null) }}>
      <p className="pin-confirm-preview">{contentText(pinTarget.content)}</p>
      <form className="form" onSubmit={updateMessagePin}>
        {!pinTarget.is_pinned && chat?.type['@type'] === 'chatTypePrivate'
          ? <label className="check-line"><input type="checkbox" name="only_for_self" />仅为自己置顶</label> : null}
        {!pinTarget.is_pinned && (chat?.type['@type'] === 'chatTypeBasicGroup' || chat?.type['@type'] === 'chatTypeSupergroup' && !channel)
          ? <label className="check-line"><input type="checkbox" name="notify_members" />通知群成员</label> : null}
        <Err message={pinError} />
        <div className="modal-actions">
          <button className="button secondary" type="button" disabled={changingPin} onClick={() => setPinTarget(null)}>返回</button>
          <button className="button primary" disabled={changingPin}>{pinTarget.is_pinned ? '确认取消置顶' : '确认置顶'}</button>
        </div>
      </form>
    </Modal> : null}
    {scheduledChat ? <ScheduledMessages path={path} chat={scheduledChat} onClose={() => setScheduledChat(null)} /> : null}
    {accountPanel === 'profile' ? <ProfileModal path={path} accountName={account.name} onClose={() => setAccountPanel(null)} notify={notify} /> : null}
    {accountPanel === 'contacts' ? <ContactsModal path={path} onClose={() => setAccountPanel(null)}
      onOpenChat={(next) => { setChats((old) => [next, ...old.filter((item) => item.id !== next.id)]); selectChat(next) }}
      onImportVCard={() => setAccountPanel('vcard_import')} notify={notify} /> : null}
    {accountPanel === 'vcard_import' ? <ContactImportModal path={path} onClose={() => setAccountPanel(null)} notify={notify} /> : null}
    {accountPanel === 'folders' ? <FoldersModal path={path} folders={folders} onClose={() => setAccountPanel(null)}
      onChanged={() => void loadFolders()} notify={notify} /> : null}
    {accountPanel === 'devices' ? <DevicesModal path={path} onClose={() => setAccountPanel(null)} notify={notify} /> : null}
    {accountPanel === 'privacy' || accountPanel === 'password' || accountPanel === 'blocked' || accountPanel === 'websites'
      ? <PrivacySecurityModal path={path} initialTab={accountPanel} onClose={() => setAccountPanel(null)} notify={notify} /> : null}
    {accountPanel === 'new_group' ? <NewGroupModal path={path} onClose={() => setAccountPanel(null)}
      onCreated={(next) => { setChats((old) => [next, ...old.filter((item) => item.id !== next.id)]); selectChat(next) }} notify={notify} /> : null}
    {accountPanel === 'new_channel' ? <NewChannelModal path={path} onClose={() => setAccountPanel(null)}
      onCreated={(next) => { setChats((old) => [next, ...old.filter((item) => item.id !== next.id)]); selectChat(next) }} notify={notify} /> : null}
    {accountPanel === 'new_direct' || accountPanel === 'new_secret' || accountPanel === 'public_chat' || accountPanel === 'join_invite'
      ? <StartChatModal path={path}
          initialTab={accountPanel === 'new_secret' ? 'secret' : accountPanel === 'public_chat' ? 'public' : accountPanel === 'join_invite' ? 'invite' : 'direct'}
          onClose={() => setAccountPanel(null)}
          onOpenChat={(next) => { setChats((old) => [next, ...old.filter((item) => item.id !== next.id)]); selectChat(next) }} notify={notify} /> : null}
    {action ? <AccountTools path={path} scope={action} chatId={chatId ?? null} topic={topicId} initialAction={initialAction}
      onClose={() => setAction(null)} onChat={(next) => { setAction(null); setChats((old) => [next, ...old.filter((item) => item.id !== next.id)]); selectChat(next) }}
      onScheduled={chat ? () => { setAction(null); setScheduledChat(chat) } : undefined}
      onMini={() => { setAction(null); setMini(true) }} onStory={() => { setAction(null); setStory(true) }} onLink={setLink}
      onPurchase={() => { setAction(null); setPurchase(true) }}
      onLogout={logoutSession} /> : null}
    {mini ? <MiniAppForm path={path} chatId={chatId ?? null} onOpen={(page) => { setMini(false); setWeb(page) }}
      onLink={(url, write) => { setMini(false); void openExternal(url, write) }} onClose={() => setMini(false)} /> : null}
    {story ? <StoryForm path={path} onClose={() => setStory(false)} onPosted={() => { setStory(false); notify('故事已提交发布') }} /> : null}
    {storyLibrary ? <StoryLibrary path={path} posterId={storyLibrary.id} posterName={storyLibrary.label} onClose={() => setStoryLibrary(null)} /> : null}
    {purchase ? <PurchaseWindow path={path} onClose={() => setPurchase(false)} onInvoice={(source) => { setPurchase(false); setInvoice(source) }} /> : null}
    {stickerPicker && chatId ? <StickerPicker path={path} chat={chatId} topic={topicId} onClose={() => setStickerPicker(false)} onMessage={(item) => {
      setHistory((old) => [item, ...old.filter((previous) => previous.id !== item.id)]); setStickerPicker(false)
    }} onEmoji={(value) => {
      changeComposer({ text: draft + value, format: 'markdown' }); setStickerPicker(false)
    }} /> : null}
    {messageInfo ? <MessageInfo path={path} message={messageInfo} onClose={() => setMessageInfo(null)} /> : null}
    {crop && attachment ? <ImageCrop file={attachment} onClose={() => setCrop(false)} onApply={(file) => {
      chooseAttachment(file, 'photo'); setCrop(false)
    }} /> : null}
    {profile ? <Modal title="Telegram 资料" description={profile.title} onClose={() => setProfile(null)}>
      <Avatar name={profile.title} /><div className="modal-actions"><button className="button secondary"
        onClick={() => { selectChat(profile); setProfile(null) }}>打开对话</button></div></Modal> : null}
    {invite ? <Modal title="Telegram 邀请" description={invite.title} onClose={() => setInvite(null)}>
      {invite.member_count !== undefined ? <p>{invite.member_count} 位成员</p> : null}
      <div className="modal-actions"><button className="button primary" onClick={() => {
        void post<{ chat?: Chat; pending?: boolean }>(`${path}/links/join`, { url: invite.url }).then((result) => {
          setInvite(null)
          if (result.chat) selectChat(result.chat)
          else notify('入群申请已提交')
        }).catch((error: unknown) => notify(errorText(error), 'error'))
      }}>{invite.creates_join_request ? '申请加入' : '加入'}</button></div></Modal> : null}
    {batch === 'forward' ? <Modal title="转发所选消息" onClose={() => setBatch(null)}>
      <EntityPicker path={path} kind="chats" label="接收对话" value={[]} disabled={sending} initialOpen
        onChange={(items) => { if (items[0]) void submitBatch(Number(items[0].value)) }} /></Modal> : null}
    {batch === 'delete' ? <Modal title={`删除 ${selection?.size ?? 0} 条消息`} onClose={() => setBatch(null)}>
      <div className="modal-actions"><button className="button secondary" disabled={sending} onClick={() => void submitBatch()}>仅从自己删除</button>
        <button className="button danger" disabled={sending} onClick={() => void submitBatch(undefined, true)}>为所有人删除</button></div></Modal> : null}
    {poll && chatId ? <PollForm path={`${path}/chats/${chatId}`} topic={topicId} onClose={() => setPoll(false)} onSent={(message) => {
      setHistory((old) => [message, ...old.filter((item) => item.id !== message.id)])
      setPoll(false)
    }} /> : null}
    {extra && chatId ? <MessageContentForm path={`${path}/chats/${chatId}`} topic={topicId} reply={replyId} onClose={() => setExtra(false)} onSent={(message) => {
      setHistory((old) => [message, ...old.filter((item) => item.id !== message.id)])
      setExtra(false)
    }} /> : null}
    {reactionPicker ? <ReactionPicker path={path} message={history.find((item) => item.id === reactionPicker.id) ?? reactionPicker}
      onReact={(emoji) => react(reactionPicker, emoji)} onClose={() => setReactionPicker(null)} /> : null}
    {closePoll ? <Modal title="结束投票" description={closePoll.content.poll?.question.text} onClose={() => setClosePoll(null)}>
      <div className="modal-actions"><button className="button secondary" onClick={() => setClosePoll(null)}>取消</button>
        <button className="button danger" onClick={() => {
          setClosePoll(null); void interact(closePoll, 'stop-poll')
        }}>确认结束投票</button></div></Modal> : null}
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
    {link ? <Modal title="打开链接" onClose={() => setLink(null)}><p className="external-url">{link}</p>
      <div className="modal-actions"><button className="button secondary" onClick={() => setLink(null)}>取消</button>
        {browserLink(link) ? <a className="button secondary" href={browserLink(link)!} target="_blank" rel="noopener noreferrer"
          onClick={() => setLink(null)}><ArrowUpRight size={16} />在本机浏览器打开</a> : null}
        <button className="button primary" onClick={() => void openExternal(link)}><ArrowUpRight size={16} />在面板中打开</button></div></Modal> : null}
    {forward ? <Modal title="转发到对话" onClose={() => setForward(null)}>
      <EntityPicker path={path} kind="chats" label="接收对话" value={[]} initialOpen
        onChange={(items) => { if (items[0]) void mutate(forward, 'forward', Number(items[0].value)) }} /></Modal> : null}
    {deleteTarget ? <Modal title="删除消息" description={contentText(deleteTarget.content).slice(0, 100)} onClose={() => setDeleteTarget(null)}>
      <div className="modal-actions"><button className="button secondary" onClick={() => void mutate(deleteTarget, 'delete', false)}>仅从自己删除</button>
        <button className="button danger" onClick={() => void mutate(deleteTarget, 'delete', true)}>为所有人删除</button></div></Modal> : null}
  </>
}
