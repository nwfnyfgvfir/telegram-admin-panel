import { useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import { api, errorText, post, type Photo, type TdFile } from './api'
import { EntityPicker, type Choice } from './EntityPicker'
import { Err, Modal } from './ui'

export type InlineBotResult = {
  id: string; title?: string; description?: string; url?: string
  photo?: Photo
  thumbnail?: { file: TdFile }
  animation?: { thumbnail?: { file: TdFile } }
  video?: { thumbnail?: { file: TdFile } }
}
type ResultPage = { inline_query_id: string; results: InlineBotResult[]; next_offset?: string }

export function InlineResults({ path, items, disabled, onSend }: {
  path: string; items: InlineBotResult[]; disabled: boolean; onSend: (item: InlineBotResult) => void
}) {
  return <div className="inline-bot-results">
    {items.map((item) => {
      const file = item.thumbnail?.file ?? item.animation?.thumbnail?.file ?? item.video?.thumbnail?.file ?? item.photo?.sizes[0]?.photo
      return <button key={item.id} type="button" className="inline-bot-card" disabled={disabled} onClick={() => onSend(item)}>
        {file ? <img src={`/api${path}/files/${file.id}?inline=true`} alt="" loading="lazy" /> : null}
        <span><strong>{item.title || item.description || item.url || '发送结果'}</strong>
          {item.title && item.description ? <small>{item.description}</small> : null}
        </span>
      </button>
    })}
  </div>
}

export function InlineBotPicker({ path, chatId, title, topic, onClose, onSent }: {
  path: string; chatId: number; title: string; topic: number | null; onClose: () => void; onSent: () => void
}) {
  const [bot, setBot] = useState<Choice[]>([])
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState('')
  const [page, setPage] = useState<ResultPage>()
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const botId = bot[0]?.value

  useEffect(() => {
    if (!botId) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void api<ResultPage>(`${path}/actions/inline_query`, {
        signal: controller.signal, method: 'POST',
        body: JSON.stringify({ chat_id: chatId, values: { bot_user_id: botId, query, offset } }),
      }).then((next) => { if (!controller.signal.aborted) setPage(next) })
        .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
    }, 300)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [botId, chatId, offset, path, query])

  function search(text: string, cursor = '') {
    setError('')
    setQuery(text)
    setOffset(cursor)
    setPage(undefined)
  }

  async function send(item: InlineBotResult) {
    if (!page || sending) return
    setSending(true)
    setError('')
    try {
      await post(`${path}/actions/send_inline`, { chat_id: chatId, forum_topic: topic,
        values: { query_id: page.inline_query_id, result_id: item.id } })
      onSent()
    } catch (failure) { setError(errorText(failure)); setSending(false) }
  }

  return <Modal title="内联机器人" description={`选中的结果将发送至「${title}」`} onClose={() => { if (!sending) onClose() }}>
    <div className="form chat-bot-picker">
      <EntityPicker path={path} kind="inline-bots" label="内联机器人" value={bot} initialOpen disabled={sending}
        onChange={(next) => { setBot(next); search('') }} />
      {botId ? <>
        <div className="search-field"><Search size={16} />
          <input aria-label="搜索机器人结果" placeholder="输入关键词搜索" value={query} autoFocus disabled={sending}
            onChange={(event) => search(event.target.value)} />
        </div>
        <Err message={error} />
        {page?.results.length ? <InlineResults key={offset} path={path} items={page.results} disabled={sending} onSend={send} />
          : !error ? <small className="muted">{page ? '没有匹配的结果' : '正在查询…'}</small> : null}
        {page?.next_offset && page.next_offset !== offset ? <button className="button secondary" disabled={sending}
          onClick={() => search(query, page.next_offset)}>下一页</button> : null}
      </> : null}
    </div>
  </Modal>
}
