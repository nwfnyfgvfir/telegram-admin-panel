import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ContactRound, Ellipsis, FileText, LockKeyhole, MapPin, Pin, PinOff, Reply, SmilePlus } from 'lucide-react'
import { post, type Content, type FormattedText, type InvoiceSource, type Message, type SenderInfo, type SponsoredMessage } from './api'
import { CustomEmoji, StickerAsset } from './StickerPicker'
import { ChatAvatar, dateLabel, messageClockLabel, Modal, openContextMenu } from './ui'

const TYPES: Record<string, string> = {
  messagePhoto: '图片', messageVideo: '视频', messageDocument: '文件', messageAudio: '音频',
  messageVoiceNote: '语音', messageSticker: '贴纸', messageAnimation: 'GIF', messagePoll: '投票', messageInvoice: '账单',
  messageContact: '联系人', messageLocation: '位置', messageVenue: '地点', messageDice: '骰子', messageChecklist: '任务清单',
}
export function contentText(content: Content) {
  return content.text?.text || content.caption?.text || content.poll?.question.text || content.venue?.title
    || content.contact?.first_name || content.list?.title.text || content.product_info?.title || TYPES[content['@type']] || 'Telegram 消息'
}

const CAPTION_TYPES = new Set(['messageAnimation', 'messageAudio', 'messageDocument', 'messagePhoto', 'messageVideo', 'messageVoiceNote'])
export function canEditCaption(content: Content) { return CAPTION_TYPES.has(content['@type']) }

const INLINE_MARKS: Record<string, 'strong' | 'em' | 'u' | 's' | 'code'> = {
  textEntityTypeBold: 'strong', textEntityTypeItalic: 'em', textEntityTypeUnderline: 'u',
  textEntityTypeStrikethrough: 's', textEntityTypeCode: 'code', textEntityTypePre: 'code', textEntityTypePreCode: 'code',
}

export function RichText({ value, onLink, onCommand, path }: {
  value: FormattedText; onLink: (url: string) => void; onCommand?: (command: string) => void; path?: string
}) {
  const { text, entities = [] } = value
  const [revealed, setRevealed] = useState<Set<number>>(() => new Set())
  const marks = entities.filter((entity) => entity.offset >= 0 && entity.length > 0 && entity.offset + entity.length <= text.length)
  const standalone = text.trim()
  if (onCommand && !marks.length && /^\/[a-z0-9_]{1,32}(?:@[a-z0-9_]{1,32})?$/i.test(standalone)) {
    marks.push({ offset: text.indexOf(standalone), length: standalone.length, type: { '@type': 'textEntityTypeBotCommand' } })
  }
  const links = marks.filter(({ type }) => ['textEntityTypeUrl', 'textEntityTypeTextUrl'].includes(type['@type']))
  for (const match of text.matchAll(/(?:https?|tg):\/\/[^\s<>"“”]+/g)) {
    const offset = match.index
    const url = match[0].replace(/[.,;!?，。；！？]+$/u, '')
    if (!links.some((item) => item.offset < offset + url.length && offset < item.offset + item.length)) {
      marks.push({ offset, length: url.length, type: { '@type': 'textEntityTypeTextUrl', url } })
    }
  }
  const boundaries = [...new Set([0, text.length, ...marks.flatMap((mark) => [mark.offset, mark.offset + mark.length])])].sort((left, right) => left - right)
  return <>{boundaries.slice(0, -1).map((start, index) => {
    const end = boundaries[index + 1]
    const active = marks.filter((mark) => mark.offset <= start && mark.offset + mark.length >= end)
    const spoiler = active.find((mark) => mark.type['@type'] === 'textEntityTypeSpoiler')
    if (spoiler && !revealed.has(spoiler.offset)) {
      return <button key={start} className="spoiler" onClick={() => setRevealed((old) => new Set([...old, spoiler.offset]))}>显示剧透</button>
    }
    const fallback = text.slice(start, end)
    const emoji = active.find((mark) => mark.offset === start && mark.length === end - start && mark.type['@type'] === 'textEntityTypeCustomEmoji')?.type.custom_emoji_id
    let node: ReactNode = path && emoji ? <CustomEmoji path={path} identity={emoji} fallback={fallback} /> : fallback
    for (const mark of active) {
      const Tag = INLINE_MARKS[mark.type['@type']]
      if (Tag) node = <Tag>{node}</Tag>
      if (mark.type['@type'] === 'textEntityTypeBlockQuote' || mark.type['@type'] === 'textEntityTypeExpandableBlockQuote') {
        node = <span className="inline-quote">{node}</span>
      }
    }
    const link = active.find(({ type }) => ['textEntityTypeUrl', 'textEntityTypeTextUrl'].includes(type['@type']))
    const url = link && (link.type.url ?? text.slice(link.offset, link.offset + link.length))
    if (url && /^(?:https?|tg):\/\//i.test(url)) {
      node = <button className="text-link" onClick={() => onLink(url)}>{node}</button>
    } else if (onCommand) {
      const entity = active.find(({ type }) => type['@type'] === 'textEntityTypeBotCommand')
      if (entity) {
        const command = text.slice(entity.offset, entity.offset + entity.length)
        node = <button type="button" className="text-link" title={`发送 ${command}`} onClick={() => onCommand(command)}>{node}</button>
      }
    }
    return <span key={start}>{node}</span>
  })}</>
}

function MessagePhoto({ src }: { src: string }) {
  const [preview, setPreview] = useState(false)
  return <>
    <button type="button" className="message-photo-button" onClick={() => setPreview(true)} aria-label="放大图片" title="放大图片">
      <img className="message-image" src={src} alt="消息图片" loading="lazy" />
    </button>
    {preview ? <Modal title="图片预览" wide onClose={() => setPreview(false)}>
      <img className="photo-preview" src={src} alt="放大的消息图片" />
    </Modal> : null}
  </>
}

export function MessageContent({ path, content, onLink, onCommand, canSave = true }: {
  path: string; content: Content; onLink: (url: string) => void; onCommand?: (command: string) => void; canSave?: boolean
}) {
  const photo = content.photo?.sizes.at(-1)
  const video = content.video?.video
  const audio = content.audio?.audio ?? content.voice_note?.voice
  const url = (id: number, inline = false) => `/api${path}/files/${id}?inline=${inline}`
  const text = content.text ?? content.caption
  const body = text?.text ? <div className="message-text"><RichText value={text} onLink={onLink} onCommand={onCommand} path={path} /></div> : null
  const point = content.location ?? content.venue?.location
  const dice = content['@type'] === 'messageDice'
  return <>
    {content.show_caption_above_media ? body : null}
    {photo ? <MessagePhoto src={url(photo.photo.id, true)} /> : null}
    {video ? <video className="message-video" controls controlsList={canSave ? undefined : 'nodownload'} preload="metadata" src={url(video.id, true)} /> : null}
    {content.animation ? <div className="message-gif"><StickerAsset path={path} asset={{ file: content.animation.animation.id,
      format: content.animation.mime_type ?? 'video/mp4', label: content.animation.file_name || 'GIF' }} /></div> : null}
    {audio ? <audio controls preload="none" src={url(audio.id, true)} /> : null}
    {content.document ? canSave ? <a className="attachment" href={url(content.document.document.id)}><FileText size={18} />{content.document.file_name}</a>
      : <span className="attachment"><LockKeyhole size={16} />{content.document.file_name}</span> : null}
    {content.sticker ? <div className="message-sticker"><StickerAsset path={path} asset={{ file: content.sticker.sticker.id,
      format: content.sticker.format?.['@type'] ?? 'stickerFormatWebp', label: content.sticker.emoji || '贴纸' }} /></div> : null}
    {content.poll ? <div><strong>{content.poll.question.text}</strong><ul>{content.poll.options.map((item, index) => <li key={index}>{item.text.text}</li>)}</ul></div> : null}
    {content.contact ? <div className="message-card"><ContactRound size={19} /><div><strong>{[content.contact.first_name, content.contact.last_name].filter(Boolean).join(' ')}</strong>
      <div className="message-card-detail" dir="ltr">{content.contact.phone_number}</div></div></div> : null}
    {point ? <div className="message-card"><MapPin size={19} /><div>
      {content.venue?.title ? <strong>{content.venue.title}</strong> : null}
      <div className="message-card-detail">{content.venue?.address || `${point.latitude.toFixed(5)}, ${point.longitude.toFixed(5)}`}</div>
      <button className="text-link" onClick={() => onLink(`https://www.openstreetmap.org/?mlat=${point.latitude}&mlon=${point.longitude}#map=15/${point.latitude}/${point.longitude}`)}>查看位置</button>
    </div></div> : null}
    {dice ? <div className="message-card dice-result"><span aria-hidden="true">{content.emoji}</span>
      <strong>{content.value ? `骰子结果 ${content.value}` : '等待骰子结果…'}</strong></div> : null}
    {!content.show_caption_above_media ? body : null}
    {!text && !photo && !video && !audio && !content.document && !content.sticker && !content.animation && !content.poll && !content.contact && !point && !dice
      ? <span>{contentText(content)}</span> : null}
  </>
}

export function SponsoredCard({ path, chatId, item, onLink }: {
  path: string; chatId: number; item: SponsoredMessage; onLink: (url: string) => void
}) {
  const element = useRef<HTMLDivElement>(null)
  const endpoint = `${path}/chats/${chatId}/sponsored/${item.message_id}/event`
  useEffect(() => {
    const node = element.current
    if (!node) return
    let visible = false
    let reported = false
    function report() {
      if (!visible || document.hidden || reported) return
      reported = true
      void post(endpoint, { action: 'view' }).catch(() => { reported = false })
    }
    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting)
      report()
    }, { threshold: 0.5 })
    observer.observe(node)
    document.addEventListener('visibilitychange', report)
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', report) }
  }, [endpoint])
  function click(url: string) {
    void post(endpoint, { action: 'click' }).catch(() => undefined)
    onLink(url)
  }
  return <div ref={element} className="sponsored"><strong>赞助消息</strong> {item.title}
    <MessageContent path={path} content={item.content} onLink={click} />
    {item.sponsor?.url ? <button className="button secondary compact" onClick={() => click(item.sponsor!.url!)}>{item.button_text || '打开'}</button> : null}
  </div>
}

function PollBubble({ poll, path, onLink, onVote }: {
  poll: NonNullable<Content['poll']>; path: string; onLink: (url: string) => void; onVote: (options: number[]) => void
}) {
  const order = poll.option_order?.length ? poll.option_order : poll.options.map((_, index) => index)
  const chosen = poll.options.flatMap((option, index) => option.is_chosen ? [index] : [])
  const quiz = poll.type?.['@type'] === 'pollTypeQuiz'
  const reveal = Boolean(quiz && (poll.is_closed || chosen.length) && poll.can_see_results)
  const explanation = reveal ? poll.type?.explanation : undefined
  const locked = poll.is_closed || Boolean(poll.vote_restriction_reason) || Boolean(chosen.length && poll.allows_revoting === false)
  return <div className="poll"><strong><RichText value={poll.question} onLink={onLink} path={path} /></strong>
    {order.map((index) => {
      const option = poll.options[index]
      if (!option) return null
      const correct = reveal && poll.type?.correct_option_ids?.includes(index)
      return <button key={option.id ?? index} className="button secondary compact" disabled={locked}
        aria-pressed={option.is_chosen ?? false} onClick={() => {
          const rest = poll.allows_multiple_answers ? chosen.filter((id) => id !== index) : []
          onVote(option.is_chosen ? rest : [...rest, index])
        }}><span>{option.is_chosen ? '✓ ' : ''}{option.text.text}{correct ? ' · 正确答案' : ''}</span>
        {poll.can_see_results ? <span>{option.vote_percentage ?? 0}%</span> : null}</button>
    })}
    <small>{poll.is_closed ? '投票已结束' : quiz ? '测验' : '投票'}{
      poll.can_see_results ? ` · ${poll.total_voter_count ?? 0} 人参与` : ' · 结果暂未公开'
    }</small>
    {explanation?.text ? <div className="poll-explanation"><RichText value={explanation} onLink={onLink} path={path} /></div> : null}
  </div>
}

function senderTone(name: string) {
  return (Array.from(name).reduce((total, char) => total + char.charCodeAt(0), 0) % 6 + 6) % 6
}

export function MessageBubble({ path, message, sender, onSender, showSender, avatarSlot, grouped, selected, highlighted, onSelect, onInfo, onReply, onEdit, onDelete, onForward, onPin, onReact, onReactionPicker, onLink, onCommand, onBot, onInvoice, onVote, onStopPoll, onChecklist, replyPreview, onQuotedReply }: {
  path: string; message: Message; sender?: SenderInfo; onSender?: () => void; showSender?: boolean; avatarSlot?: 'empty' | 'visible'; grouped?: boolean
  onReply: () => void; onEdit: () => void; onDelete: () => void; onForward: () => void;
  onReact: (emoji: string) => void; onReactionPicker: () => void; onLink: (url: string) => void;
  onCommand?: (command: string) => void; onPin?: () => void
  onBot: (row: number, column: number) => void; onInvoice: (source: InvoiceSource) => void
  onVote: (options: number[]) => void; onStopPoll: () => void
  onChecklist: (task: number, done: boolean) => void
  replyPreview?: string; onQuotedReply?: () => void
  selected?: boolean; highlighted?: boolean; onSelect: () => void; onInfo: () => void
}) {
  const pending = message.sending_state?.['@type']
  const checklist = message.content.list
  const menu = useRef<HTMLDivElement>(null)
  return <article data-message={message.id}
    className={`message-row${message.is_outgoing ? ' outgoing' : ''}${highlighted ? ' highlighted' : ''}${grouped ? ' grouped' : ''}${avatarSlot ? ' has-sender-col' : ''}`}
    onDoubleClick={(event) => {
      if (selected !== undefined) return
      if ((event.target as Element).closest('button, a, input, textarea, video, audio, [popover]')) return
      window.getSelection()?.removeAllRanges()
      onReply()
    }}
    onContextMenu={(event) => {
      const selection = window.getSelection()
      if ((event.target as Element).closest('input, textarea, video, audio, [popover]') ||
        (selection?.anchorNode && event.currentTarget.contains(selection.anchorNode) && selection.toString())) return
      event.preventDefault()
      openContextMenu(menu.current, event.clientX, event.clientY)
    }}>
    {selected !== undefined ? <input type="checkbox" aria-label="选择消息" checked={selected} onChange={onSelect} /> : null}
    {!message.is_outgoing && avatarSlot ? <span className="message-sender-avatar">
      {avatarSlot === 'visible' && sender ? <button type="button" className="sender-profile-link"
        aria-label={selected === undefined ? `查看 ${sender.name} 的资料` : '切换消息选择'} onClick={selected === undefined ? onSender : onSelect}>
        <ChatAvatar path={path} name={sender.name} fileId={sender.photo_id} size="sm" />
      </button> : null}
    </span> : null}
    <div className="bubble">
      {showSender && sender ? <button type="button" className={`sender-profile-link message-sender-name sender-tone-${senderTone(sender.name)}`} onClick={selected === undefined ? onSender : onSelect}>{sender.name}</button> : null}
      {onQuotedReply ? <button type="button" className="quoted-message" onClick={onQuotedReply}>
        {message.reply_to?.quote?.text?.text || replyPreview || '查看原消息'}</button> : null}
      {message.content.poll ? <PollBubble poll={message.content.poll} path={path} onLink={onLink} onVote={onVote} />
        : checklist ? <div className="message-checklist"><strong><RichText value={checklist.title} onLink={onLink} path={path} /></strong>
          {checklist.tasks.map((task) => <div className="checklist-task" key={task.id}>
            <input type="checkbox" aria-label={task.text.text} checked={Boolean(task.completion_date)}
              disabled={!checklist.can_mark_tasks_as_done || Boolean(pending)} onChange={(event) => onChecklist(task.id, event.target.checked)} />
            <span><RichText value={task.text} onLink={onLink} path={path} /></span>
          </div>)}</div> : <MessageContent path={path} content={message.content} onLink={onLink} onCommand={onCommand} canSave={message.can_be_saved !== false} />}
      {message.content['@type'] === 'messageInvoice' ? <button className="button secondary compact" onClick={() => onInvoice({ chat_id: message.chat_id, message_id: message.id })}>查看账单</button> : null}
      {message.reply_markup?.rows?.map((row, index) => <div className="inline-buttons" key={index}>{row.map((button, column) =>
        <button className="button secondary compact" key={column} onClick={() => onBot(index, column)}>{button.text}</button>)}</div>)}
      {message.interaction_info?.reactions?.reactions?.length ? <div className="reaction-chips">{message.interaction_info.reactions.reactions.map((reaction, i) =>
        reaction.type.emoji ? <button key={reaction.type.emoji} className="reaction-chip" aria-pressed={reaction.is_chosen}
          onClick={() => onReact(reaction.type.emoji!)}>{reaction.type.emoji} {reaction.total_count}</button>
          : <span key={i}>{reaction.type['@type'] === 'reactionTypePaid' ? '⭐' : '✦'} {reaction.total_count}</span>)}</div> : null}
      <small className="message-time" title={dateLabel(message.date)}>{message.is_pinned ? <Pin size={11} aria-label="已置顶消息" /> : null}
        {messageClockLabel(message.date)}{pending ? pending.endsWith('Failed') ? ' · 发送失败' : ' · 发送中' : ''}</small>
    </div>
    <span className="message-hover-actions">
      <button className="icon-button message-menu-button" type="button" title="回复消息（双击消息也可回复）" aria-label="回复消息"
        onClick={onReply}><Reply size={15} /></button>
      <button className="icon-button message-menu-button" type="button" title="消息操作" aria-label="消息操作" onClick={(event) => {
        const trigger = event.currentTarget.getBoundingClientRect()
        openContextMenu(menu.current, trigger.left, trigger.bottom)
      }}><Ellipsis size={16} /></button>
    </span>
    <div className="action-popover" popover="auto" ref={menu} aria-label="消息操作" onClick={(event) => {
      if ((event.target as HTMLElement).closest('button')) menu.current?.hidePopover()
    }}>
      <button onClick={onReply}>回复</button><button onClick={onInfo}>消息信息</button><button onClick={onSelect}>选择消息</button>
      {onPin && !pending ? <button onClick={onPin}>{message.is_pinned ? <PinOff size={14} /> : <Pin size={14} />}
        {message.is_pinned ? '取消置顶' : '置顶消息'}</button> : null}
      <button onClick={onReactionPicker}><SmilePlus size={14} />表情反应</button>
      {message.can_be_saved !== false ? <button onClick={onForward}>转发</button> : null}
      {message.is_outgoing && message.content['@type'] === 'messageText' ? <button onClick={onEdit}>编辑</button> : null}
      {message.is_outgoing && canEditCaption(message.content) ? <button onClick={onEdit}>编辑媒体说明</button> : null}
      {message.is_outgoing && message.content.poll && !message.content.poll.is_closed ? <button onClick={onStopPoll}>结束投票</button> : null}
      <button className="negative" onClick={onDelete}>删除</button>
    </div>
  </article>
}
