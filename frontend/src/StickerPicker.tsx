import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, errorText, post, type Message } from './api'
import { Empty, Err, Modal } from './ui'

type Asset = { file: number; format: string; label: string; emoji_id?: string | null; token?: string }
type Library = 'stickers' | 'gifs' | 'emoji'

async function readSticker(response: Response) {
  if (!response.ok || !response.body) throw new Error('贴纸无法加载')
  const reader = response.body.pipeThrough(new DecompressionStream('gzip')).getReader()
  const decoder = new TextDecoder()
  let length = 0
  let json = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.length
      if (length > 768 * 1024) throw new Error('贴纸文件过大')
      json += decoder.decode(value, { stream: true })
    }
    const data = JSON.parse(json + decoder.decode())
    if (!data || !Array.isArray(data.layers) || ![data.w, data.h, data.fr, data.ip, data.op].every(Number.isFinite)
      || data.w < 1 || data.h < 1 || data.w > 512 || data.h > 512 || data.fr < 1 || data.fr > 120
      || data.op <= data.ip || data.op - data.ip > 10 * data.fr || data.fonts || data.chars || data.segments) {
      throw new Error('贴纸格式无效')
    }
    const assets = data.assets ?? []
    if (!Array.isArray(assets) || assets.length > 100 || assets.some((asset) => typeof asset?.id !== 'string'
      || !Array.isArray(asset.layers) || asset.p !== undefined || asset.u !== undefined)) throw new Error('贴纸包含不支持的资源')
    const resources = new Map<string, { layers: unknown[] }>(assets.map((asset) => [asset.id, asset]))
    const verified = new Set<string>()
    function validate(layers: unknown[], lineage: Set<string>) {
      if (layers.length > 240) throw new Error('贴纸图层过多')
      for (const value of layers) {
        const layer = value as { ty?: number; refId?: string } | null
        if (!layer || ![0, 1, 3, 4].includes(layer.ty ?? -1)) throw new Error('贴纸包含不支持的图层')
        if (layer.ty !== 0) continue
        const ref = layer.refId
        const asset = ref && resources.get(ref)
        if (!ref || !asset || lineage.has(ref) || lineage.size >= 12) throw new Error('贴纸图层引用无效')
        if (!verified.has(ref)) { validate(asset.layers, new Set([...lineage, ref])); verified.add(ref) }
      }
    }
    validate(data.layers, new Set())
    for (const [id, asset] of resources) validate(asset.layers, new Set([id]))
    return data
  } finally { void reader.cancel().catch(() => undefined) }
}

function Tgs({ source, label }: { source: string; label: string }) {
  const element = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!element.current) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!visible || failed) return
    const controller = new AbortController()
    let player: { destroy(): void } | undefined
    const container = element.current
    const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches
    void Promise.all([fetch(source, { signal: controller.signal }).then(readSticker), import('lottie-web/build/player/lottie_light')])
      .then(([animationData, { default: lottie }]) => {
        if (!container || controller.signal.aborted) return
        const animation = lottie.loadAnimation({ container, animationData, renderer: 'svg', loop: animate, autoplay: animate })
        player = animation
        animation.addEventListener('data_failed', () => setFailed(true))
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => { controller.abort(); player?.destroy() }
  }, [source, visible, failed])
  return <span ref={element} className="tgs-player" role="img" aria-label={label}>{failed ? label : null}</span>
}

export function StickerAsset({ path, asset }: { path: string; asset: Asset }) {
  const src = `/api${path}/files/${asset.file}?inline=true`
  if (asset.format === 'stickerFormatTgs') return <Tgs source={src} label={asset.label} />
  if (asset.format === 'stickerFormatWebm' || asset.format.startsWith('video/')) {
    return <video src={src} aria-label={asset.label} muted loop autoPlay={!matchMedia('(prefers-reduced-motion: reduce)').matches} playsInline preload="metadata" />
  }
  return <img src={src} alt={asset.label} loading="lazy" />
}

export function CustomEmoji({ path, identity, fallback }: { path: string; identity: string; fallback: string }) {
  const [asset, setAsset] = useState<Asset | null>(null)
  const element = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!element.current) return
    const controller = new AbortController()
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      void api<Asset>(`${path}/custom-emoji/${identity}`, { signal: controller.signal }).then(setAsset).catch(() => undefined)
    })
    observer.observe(element.current)
    return () => { controller.abort(); observer.disconnect() }
  }, [path, identity])
  return <span ref={element} className="custom-emoji">{asset ? <StickerAsset path={path} asset={asset} /> : fallback}</span>
}

export function StickerPicker({ path, chat, topic, onClose, onMessage, onEmoji }: {
  path: string; chat: number; topic: number | null; onClose: () => void; onMessage: (message: Message) => void; onEmoji: (value: string) => void
}) {
  const [kind, setKind] = useState<Library>('stickers')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<Asset[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const operation = useRef<{ token: string; id: string } | null>(null)
  const endpoint = `${path}/chats/${chat}/media-picker`
  useEffect(() => {
    const controller = new AbortController()
    void api<{ items: Asset[] }>(`${endpoint}?kind=${kind}&query=${encodeURIComponent(query)}`, { signal: controller.signal })
      .then(({ items }) => setItems(items)).catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [endpoint, kind, query])
  function searchMedia(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (query === search.trim()) return
    setItems([]); setLoading(true); setError(''); setQuery(search.trim())
  }
  async function select(asset: Asset) {
    if (kind === 'emoji' && asset.emoji_id) { onEmoji(`[${asset.label}](tg://emoji?id=${asset.emoji_id})`); return }
    if (!asset.token) return
    setSending(true); setError('')
    if (operation.current?.token !== asset.token) operation.current = { token: asset.token, id: crypto.randomUUID() }
    try {
      const result = await post<{ message: Message }>(endpoint, { token: asset.token, operation_id: operation.current.id, forum_topic: topic })
      onMessage(result.message)
    } catch (failure) { setError(errorText(failure)) }
    finally { setSending(false) }
  }
  return <Modal title="贴纸与 GIF" onClose={onClose}>
    <div className="story-controls">{Object.entries({ stickers: '贴纸', gifs: 'GIF', emoji: '自定义表情' }).map(([value, label]) =>
      <button key={value} className={`button ${kind === value ? 'primary' : 'secondary'} compact`} aria-pressed={kind === value}
        disabled={sending} onClick={() => {
          if (kind === value) return
          setSearch(''); setQuery(''); setKind(value as Library); setItems([]); setError(''); setLoading(true)
        }}>{label}</button>)}</div>
    <form className="search-field" onSubmit={searchMedia}><input aria-label="搜索贴纸或 GIF" value={search}
      onChange={(event) => setSearch(event.target.value)} maxLength={120} placeholder="输入表情或关键词" />
      <button className="button secondary compact" disabled={sending}>搜索</button></form>
    <Err message={error} />
    {items.length ? <div className="sticker-grid">{items.map((asset) => <button key={`${kind}:${asset.file}`} type="button"
      className="sticker-option" aria-label={`${kind === 'emoji' ? '插入' : '发送'} ${asset.label}`} disabled={sending}
      onClick={() => void select(asset)}><StickerAsset path={path} asset={asset} /></button>)}</div>
      : <Empty title={loading ? '正在搜索…' : '没有匹配的媒体'} />}
  </Modal>
}
