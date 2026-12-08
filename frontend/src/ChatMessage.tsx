import type { ReactNode } from 'react'
import { Ellipsis, FileText, LockKeyhole, SmilePlus } from 'lucide-react'
import type { Content, FormattedText, InvoiceSource, Message } from './api'
import { dateLabel } from './ui'

const TYPES: Record<string, string> = {
  messagePhoto: '图片', messageVideo: '视频', messageDocument: '文件', messageAudio: '音频',
  messageVoiceNote: '语音', messageSticker: '贴纸', messagePoll: '投票', messageInvoice: '账单',
}
export function contentText(content: Content) {
  return content.text?.text || content.caption?.text || content.product_info?.title || TYPES[content['@type']] || 'Telegram 消息'
}

function RichText({ value, onLink }: { value: FormattedText; onLink: (url: string) => void }) {
  const { text, entities = [] } = value
  const links = [...entities.filter((entity) => ['textEntityTypeUrl', 'textEntityTypeTextUrl'].includes(entity.type['@type'])),
    ...Array.from(text.matchAll(/https?:\/\/[^\s<>"“”]+/g), (match) => ({ offset: match.index, length: match[0].length, type: { '@type': 'url', url: match[0] } }))]
    .sort((a, b) => a.offset - b.offset)
  const parts: ReactNode[] = []
  let last = 0
  for (const link of links) {
    if (link.offset < last) continue
    const label = text.slice(link.offset, link.offset + link.length)
    const url = link.type.url ?? label
    if (!/^https?:\/\//i.test(url)) continue
    parts.push(text.slice(last, link.offset), <button key={link.offset} className="text-link" onClick={() => onLink(url)}>{label}</button>)
    last = link.offset + link.length
  }
  parts.push(text.slice(last))
  return <>{parts}</>
}

export function MessageContent({ path, content, onLink, canSave = true }: {
  path: string; content: Content; onLink: (url: string) => void; canSave?: boolean
}) {
  const photo = content.photo?.sizes.at(-1)
  const video = content.video?.video ?? content.animation?.animation
  const audio = content.audio?.audio ?? content.voice_note?.voice
  const url = (id: number, inline = false) => `/api${path}/files/${id}?inline=${inline}`
  const text = content.text ?? content.caption
  return <>
    {photo ? <img className="message-image" src={url(photo.photo.id, true)} alt="消息图片" loading="lazy" /> : null}
    {video ? <video className="message-video" controls preload="metadata" src={url(video.id, true)} /> : null}
    {audio ? <audio controls preload="none" src={url(audio.id, true)} /> : null}
    {content.document ? canSave ? <a className="attachment" href={url(content.document.document.id)}><FileText size={18} />{content.document.file_name}</a>
      : <span className="attachment"><LockKeyhole size={16} />{content.document.file_name}</span> : null}
    {content.sticker ? <img className="sticker" src={url(content.sticker.sticker.id, true)} alt={content.sticker.emoji || '贴纸'} loading="lazy" /> : null}
    {content.poll ? <div><strong>{content.poll.question.text}</strong><ul>{content.poll.options.map((item, index) => <li key={index}>{item.text.text}</li>)}</ul></div> : null}
    {content.contact ? <p>{content.contact.first_name} {content.contact.last_name} · {content.contact.phone_number}</p> : null}
    {content.location ? <button className="text-link" onClick={() => onLink(`https://www.openstreetmap.org/?mlat=${content.location?.latitude}&mlon=${content.location?.longitude}`)}>查看位置</button> : null}
    {text ? <div className="message-text"><RichText value={text} onLink={onLink} /></div> : null}
    {!text && !photo && !video && !audio && !content.document && !content.sticker && !content.poll && !content.contact && !content.location
      ? <span>{contentText(content)}</span> : null}
  </>
}

export function MessageBubble({ path, message, onReply, onEdit, onDelete, onForward, onReact, onLink, onBot, onInvoice, onVote }: {
  path: string; message: Message; onReply: () => void; onEdit: () => void; onDelete: () => void; onForward: () => void;
  onReact: () => void; onLink: (url: string) => void; onBot: (row: number, column: number) => void; onInvoice: (source: InvoiceSource) => void
  onVote: (options: number[]) => void
}) {
  const pending = message.sending_state?.['@type']
  return <article className={`message-row ${message.is_outgoing ? 'outgoing' : ''}`}>
    <div className="bubble">
      {message.reply_to?.message_id ? <blockquote>{message.reply_to.quote?.text?.text ?? `回复消息 ${message.reply_to.message_id}`}</blockquote> : null}
      {message.content.poll ? <div className="poll"><strong>{message.content.poll.question.text}</strong>
        {message.content.poll.options.map((item, index) => <button key={index} className="button secondary compact"
          disabled={message.content.poll?.is_closed} aria-pressed={item.is_chosen ?? false} onClick={() => {
            const poll = message.content.poll
            const chosen = poll?.options.flatMap((option, i) => option.is_chosen && i !== index ? [i] : []) ?? []
            onVote(poll?.allows_multiple_answers ? item.is_chosen ? chosen : [...chosen, index] : item.is_chosen ? [] : [index])
          }}>{item.is_chosen ? '✓ ' : ''}{item.text.text}{message.content.poll?.can_see_results ? ` · ${item.vote_percentage ?? 0}%` : ''}</button>)}
      </div> : <MessageContent path={path} content={message.content} onLink={onLink} canSave={message.can_be_saved !== false} />}
      {message.content['@type'] === 'messageInvoice' ? <button className="button secondary compact" onClick={() => onInvoice({ chat_id: message.chat_id, message_id: message.id })}>查看账单</button> : null}
      {message.reply_markup?.rows?.map((row, index) => <div className="inline-buttons" key={index}>{row.map((button, column) =>
        <button className="button secondary compact" key={column} onClick={() => onBot(index, column)}>{button.text}</button>)}</div>)}
      {message.interaction_info?.reactions?.reactions?.length ? <div className="reaction-chips">{message.interaction_info.reactions.reactions.map((reaction, i) =>
        <span key={i}>{reaction.type.emoji ?? '✦'} {reaction.total_count}</span>)}</div> : null}
      <small className="message-time">{dateLabel(message.date)}{pending ? pending.endsWith('Failed') ? ' · 发送失败' : ' · 发送中' : ''}</small>
    </div>
    <details className="message-menu"><summary title="消息操作" aria-label="消息操作"><Ellipsis size={17} /></summary><div>
      <button onClick={onReply}>回复</button><button onClick={onReact}><SmilePlus size={14} />赞</button>
      {message.can_be_saved !== false ? <button onClick={onForward}>转发</button> : null}
      {message.is_outgoing && message.content['@type'] === 'messageText' ? <button onClick={onEdit}>编辑</button> : null}
      <button className="negative" onClick={onDelete}>删除</button></div>
    </details>
  </article>
}
