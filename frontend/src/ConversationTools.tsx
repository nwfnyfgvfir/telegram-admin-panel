import { useCallback, useEffect, useRef, useState } from 'react'
import { Archive, ArchiveRestore, ArrowUpRight, Bell, BellOff, Check, CheckCheck, Clock3, Ellipsis, List, Mail, Pin, PinOff } from 'lucide-react'
import { api, errorText, type Chat, type Message } from './api'
import { contentText } from './ChatMessage'
import { ChatAvatar, chatTimeLabel, dateLabel, Empty, Err, Modal, openContextMenu } from './ui'

type Pins = { items: Message[]; next: number | null }

export function PinnedMessages({ path, chatId, topic, revision, onJump }: {
  path: string; chatId: number; topic: number | null; revision: number; onJump: (message: Message) => void
}) {
  const [items, setItems] = useState<Message[]>([])
  const [next, setNext] = useState<number | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [showList, setShowList] = useState(false)
  const request = useRef<AbortController | null>(null)

  const load = useCallback(async (before = 0) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    try {
      const result = await api<Pins>(
        `${path}/chats/${chatId}/pinned-messages?before=${before}${topic ? `&forum_topic=${topic}` : ''}`,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      setItems((prior) => before ? [...prior, ...result.items.filter((item) => !prior.some(({ id }) => id === item.id))] : result.items)
      setNext(result.next === before ? null : result.next)
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorText(failure))
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }, [chatId, path, topic])

  useEffect(() => {
    void load()
    return () => request.current?.abort()
  }, [load, revision])

  function jump(message: Message) {
    setShowList(false)
    onJump(message)
  }

  return <>
    {items[0] ? <div className="pinned-strip">
      <button className="pinned-preview" type="button" onClick={() => jump(items[0])}>
        <Pin size={17} /><span><strong>置顶消息</strong><small>{contentText(items[0].content)}</small></span>
        <ArrowUpRight size={15} />
      </button>
      <button type="button" className="icon-button" aria-label="查看全部置顶消息" title="查看全部置顶消息"
        onClick={() => setShowList(true)}><List size={19} /></button>
    </div> : (error || next) && !showList ? <div className="pinned-strip">
      <button className="button secondary compact" onClick={() => setShowList(true)}>查看置顶消息</button>
    </div> : null}
    {showList ? <Modal title="置顶消息" onClose={() => setShowList(false)}>
      <Err message={error} />
      {error ? <button className="button secondary compact" onClick={() => void load()}>重试</button> : null}
      <div className="conversation-message-list">{items.map((message) =>
        <button className="conversation-message" key={message.id} type="button" onClick={() => jump(message)}>
          <span>{contentText(message.content)}</span><small>{dateLabel(message.date)}</small>
        </button>)}</div>
      {!items.length && !error ? <Empty title={pending ? '正在加载置顶消息…' : '没有置顶消息'} /> : null}
      {next ? <button className="button secondary compact" disabled={pending} onClick={() => void load(next)}>加载更多</button> : null}
    </Modal> : null}
  </>
}

export function ScheduledMessages({ path, chat, onClose }: { path: string; chat: Chat; onClose: () => void }) {
  const [items, setItems] = useState<Message[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void api<{ messages: Message[] }>(`${path}/actions/scheduled`, {
      method: 'POST', body: JSON.stringify({ chat_id: chat.id, values: {} }), signal: controller.signal,
    }).then(({ messages }) => { if (!controller.signal.aborted) setItems(messages ?? []) })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorText(failure)) })
    return () => controller.abort()
  }, [path, chat.id])

  return <Modal title="定时消息" description={chat.title} onClose={onClose}>
    <Err message={error} />
    {!error && !items?.length ? <Empty title={items ? '没有待发送的定时消息' : '正在加载定时消息…'} /> : null}
    <div className="conversation-message-list">{items?.map((message) => <div className="conversation-message" key={message.id}>
      <span>{contentText(message.content)}</span>
      <small>{message.scheduling_state?.send_date ? dateLabel(message.scheduling_state.send_date) : '等待发送'}</small>
    </div>)}</div>
  </Modal>
}

export type ConversationAction = 'archive' | 'unarchive' | 'mark_unread' | 'pin' | 'scheduled' | 'mute' | 'unmute'
export type ChatPosition = NonNullable<Chat['positions']>[number]

export function ConversationRow({ path, chat, selected, archived, folder, onOpen, onAction }: {
  path: string; chat: Chat; selected: boolean; archived: boolean; folder: string; onOpen: () => void
  onAction: (action: ConversationAction, position?: ChatPosition) => void
}) {
  const popover = useRef<HTMLDivElement>(null)
  const archivedPosition = chat.positions?.find(({ list }) => list['@type'] === 'chatListArchive')
  const position = chat.positions?.find(({ list }) => folder
    ? list.chat_folder_id === Number(folder) : list['@type'] === (archived ? 'chatListArchive' : 'chatListMain'))
  const canArchive = !archivedPosition && (!archived || Boolean(chat.positions?.some(({ list }) => list['@type'] === 'chatListMain')))
  const muted = (chat.notification_settings?.mute_for ?? 0) > 0
  const draftText = chat.draft_message?.input_message_text?.text?.text?.trim()
  const outgoing = Boolean(chat.last_message?.is_outgoing)
  const readOutbox = outgoing && chat.last_message && (chat.last_read_outbox_message_id ?? 0) >= chat.last_message.id

  function act(action: ConversationAction) {
    popover.current?.hidePopover()
    onAction(action, position)
  }

  return <div className={`conversation-row${selected ? ' selected' : ''}`} onContextMenu={(event) => {
    event.preventDefault()
    openContextMenu(popover.current, event.clientX, event.clientY)
  }}>
    <button className="chat-preview" onClick={onOpen}>
      <ChatAvatar path={path} name={chat.title} fileId={chat.photo?.small?.id} size="md" />
      <span className="chat-preview-body">
        <span className="chat-preview-top">
          <strong className="chat-preview-title">{chat.title}</strong>
          {muted ? <BellOff size={12} className="chat-mute-icon" aria-label="已静音" /> : null}
          <span className="chat-preview-meta">
            {outgoing ? (readOutbox ? <CheckCheck size={13} className="chat-tick read" /> : <Check size={13} className="chat-tick" />) : null}
            {chat.last_message?.date ? <time className="chat-row-time">{chatTimeLabel(chat.last_message.date)}</time> : null}
          </span>
        </span>
        <span className="chat-preview-bottom">
          <small className="chat-preview-snippet">
            {draftText ? <><span className="chat-draft-tag">草稿: </span>{draftText}</>
              : chat.last_message ? contentText(chat.last_message.content) : '暂无消息'}
          </small>
          <span className="chat-preview-badges">
            {position?.is_pinned ? <Pin size={13} className="chat-pin-icon" aria-label="已置顶对话" /> : null}
            {chat.unread_count ? <em className={muted ? 'unread-muted' : undefined}>{chat.unread_count}</em>
              : chat.is_marked_as_unread ? <i className={`chat-unread-dot${muted ? ' unread-muted' : ''}`} aria-label="未读" /> : null}
          </span>
        </span>
      </span>
    </button>
    <button className="icon-button conversation-menu-button" aria-label={`${chat.title}的对话操作`} onClick={(event) => {
      const trigger = event.currentTarget.getBoundingClientRect()
      openContextMenu(popover.current, trigger.left, trigger.bottom)
    }}><Ellipsis size={16} /></button>
    <div ref={popover} popover="auto" className="action-popover" aria-label="对话操作">
      {position ? <button onClick={() => act('pin')}>{position.is_pinned ? <PinOff size={15} /> : <Pin size={15} />}
        {position.is_pinned ? '取消置顶对话' : '置顶对话'}</button> : null}
      <button onClick={() => act(muted ? 'unmute' : 'mute')}>{muted ? <Bell size={15} /> : <BellOff size={15} />}
        {muted ? '取消静音' : '静音对话'}</button>
      <button onClick={() => act(canArchive ? 'archive' : 'unarchive')}>{canArchive ? <Archive size={15} /> : <ArchiveRestore size={15} />}
        {canArchive ? '归档对话' : '移出归档'}</button>
      <button onClick={() => act('mark_unread')}><Mail size={15} />标为未读</button>
      {chat.type['@type'] !== 'chatTypeSecretChat' ? <button onClick={() => act('scheduled')}><Clock3 size={15} />查看定时消息</button> : null}
    </div>
  </div>
}
