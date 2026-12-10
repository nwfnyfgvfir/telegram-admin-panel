import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { api, errorText } from './api'
import { dateLabel, Err } from './ui'

export type Choice = {
  value: string
  label: string
  detail: string
  date?: number
  current?: boolean
  first_name?: string
  last_name?: string
}
export type ChoiceKind =
  | 'users' | 'people' | 'bots' | 'inline-bots' | 'contacts' | 'blocked' | 'members' | 'admins' | 'requests'
  | 'chats' | 'groups' | 'public' | 'folders' | 'sessions' | 'unconfirmed-sessions' | 'websites' | 'topics'
  | 'messages' | 'stories' | 'story-albums' | 'album-stories'

export function choiceEndpoint(path: string, kind: ChoiceKind, options: {
  query?: string; chatId?: number | null; topic?: number | null; album?: string; before?: number; selected?: number[]; inviteLink?: string
} = {}) {
  const params = new URLSearchParams({ kind })
  if (options.query) params.set('query', options.query)
  if (options.chatId != null) params.set('chat_id', String(options.chatId))
  if (options.topic != null) params.set('forum_topic', String(options.topic))
  if (options.album) params.set('album_id', options.album)
  if (options.before) params.set('before', String(options.before))
  if (options.inviteLink) params.set('invite_link', options.inviteLink)
  options.selected?.forEach((id) => params.append('selected', String(id)))
  return `${path}/choices?${params}`
}

export function EntityPicker({ path, kind, label, value, onChange, chatId, topic, album, inviteLink, multiple, ordered, disabled,
  excludeCurrent = false, initialOpen = false }: {
  path: string; kind: ChoiceKind; label: string; value: Choice[]; onChange: (items: Choice[]) => void
  chatId?: number | null; topic?: number | null; album?: string; multiple?: boolean; ordered?: boolean; disabled?: boolean
  excludeCurrent?: boolean; initialOpen?: boolean; inviteLink?: string
}) {
  const [open, setOpen] = useState(initialOpen)
  const [query, setQuery] = useState('')
  const [options, setOptions] = useState<Choice[]>([])
  const [before, setBefore] = useState(0)
  const [next, setNext] = useState(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const url = choiceEndpoint(path, kind, { query, chatId, topic, album, before, inviteLink })

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setError('')
      setPending(true)
      void api<{ items: Choice[]; next: number }>(url, { signal: controller.signal }).then((result) => {
        if (controller.signal.aborted) return
        setOptions((previous) => before
          ? [...new Map([...previous, ...result.items].map((item) => [item.value, item])).values()] : result.items)
        setNext(result.next === before ? 0 : result.next)
      }).catch((failure) => {
        if (!controller.signal.aborted) setError(errorText(failure))
      }).finally(() => {
        if (!controller.signal.aborted) setPending(false)
      })
    }, before ? 0 : 180)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [before, open, url])

  const visible = excludeCurrent ? options.filter((item) => !item.current) : options
  function close() {
    setOpen(false)
    setQuery('')
    setOptions([])
    setError('')
    setBefore(0)
    setNext(0)
    setPending(false)
    trigger.current?.focus()
  }
  function select(item: Choice) {
    if (multiple) {
      const exists = value.some(({ value: key }) => key === item.value)
      onChange(exists ? value.filter(({ value: key }) => key !== item.value) : [...value, item])
    } else {
      onChange([item])
      close()
    }
  }
  function move(index: number, delta: number) {
    const nextOrder = value.slice()
    const [item] = nextOrder.splice(index, 1)
    nextOrder.splice(index + delta, 0, item)
    onChange(nextOrder)
  }
  return <div className="entity-picker">
    <div className="entity-picker-header"><strong>{label}</strong>
      <button ref={trigger} type="button" className="button secondary compact" disabled={disabled} aria-expanded={open}
        onClick={() => { if (open) close(); else { setPending(true); setOpen(true) } }}>{open ? '完成选择' : `选择${label}`}</button></div>
    {value.length ? <ul className="entity-selected">{value.map((item, index) => <li key={item.value}>
      <span>{item.label}{item.detail ? <small>{item.detail}</small> : null}</span>
      {ordered ? <>
        <button className="icon-button" type="button" aria-label={`上移${item.label}`} disabled={disabled || !index}
          onClick={() => move(index, -1)}><ChevronUp size={14} /></button>
        <button className="icon-button" type="button" aria-label={`下移${item.label}`} disabled={disabled || index === value.length - 1}
          onClick={() => move(index, 1)}><ChevronDown size={14} /></button>
      </> : null}
      <button className="icon-button" type="button" aria-label={`移除${item.label}`} disabled={disabled}
        onClick={() => onChange(value.filter((candidate) => candidate.value !== item.value))}><X size={14} /></button>
    </li>)}</ul> : null}
    {open ? <div className="entity-picker-search">
      <label className="search-field"><Search size={16} /><input aria-label={`搜索${label}`} autoFocus value={query}
        disabled={disabled} placeholder={kind === 'messages' ? '搜索消息内容' : '搜索名称或用户名'}
        onChange={(event) => {
          setOptions([]); setBefore(0); setNext(0); setPending(true); setQuery(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            if (!pending && visible.length === 1) select(visible[0])
          } else if (event.key === 'Escape') { event.preventDefault(); close() }
        }} /></label>
      <div className="entity-options">
        {visible.map((item) => <button key={item.value} type="button" disabled={disabled}
          aria-pressed={value.some((chosen) => chosen.value === item.value)} onClick={() => select(item)}>
          <span>{item.label}</span><small>{[item.detail, item.date ? dateLabel(item.date) : ''].filter(Boolean).join(' · ')}</small>
        </button>)}
      </div>
      {pending ? <small className="muted">正在查找…</small> : !visible.length && !error ? <small className="muted">
        {kind === 'public' && !query ? '输入名称或用户名开始查找' : '没有匹配的结果'}
      </small> : null}
      <Err message={error} />
      {next ? <button className="button secondary compact" type="button" disabled={pending || disabled}
        onClick={() => { setBefore(next); setPending(true) }}>加载更多</button> : null}
    </div> : null}
  </div>
}
