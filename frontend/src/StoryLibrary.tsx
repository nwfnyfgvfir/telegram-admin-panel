import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, BarChart3, ChevronLeft, ChevronRight, Eye, FolderHeart, Plus, Search } from 'lucide-react'
import { api, errorText, patch, post, type FormattedText, type Photo, type TdFile } from './api'
import { extractStatMetrics } from './ChatManageModals'
import { choiceEndpoint, type Choice } from './EntityPicker'
import { ChatAvatar, dateLabel, Empty, Err } from './ui'

type StorySummary = { story_id: number; date: number }
type StoryPage = { poster_id: number; items: StorySummary[]; next: number }
type Story = {
  id: number; can_be_edited?: boolean; can_be_deleted?: boolean; caption?: FormattedText
  content: { photo?: Photo; video?: { video: TdFile } }
  music?: { audio: TdFile }
  interaction_info?: { view_count: number; reaction_count: number }
}
type StoryList = 'active' | 'profile' | 'archive'
type StoryAlbum = { id: number; name: string; story_ids?: number[] }
type StoryInteraction = {
  actor_id?: { user_id?: number; chat_id?: number }
  interaction_date?: number
  type?: { '@type'?: string; chosen_reaction_type?: { emoji?: string } }
}

const STORY_REACTIONS = ['❤', '👍', '🔥', '👏', '😁', '🎉']

export function StoryLibrary({ path, posterId }: { path: string; posterId?: number }) {
  const [section, setSection] = useState<'stories' | 'albums'>('stories')
  const [type, setType] = useState<StoryList>('active')
  const [stories, setStories] = useState<StoryPage | null>(null)
  const [index, setIndex] = useState(0)
  const [cursor, setCursor] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [placement, setPlacement] = useState('')
  const [archiving, setArchiving] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void api<StoryPage>(`${path}/stories?list_type=${type}&before=${cursor}${posterId ? `&poster_id=${posterId}` : ''}`, { signal: controller.signal })
      .then((result) => setStories((prior) => cursor && prior ? { ...result, items: [...prior.items, ...result.items] } : result))
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path, posterId, type, cursor])

  async function moveChatStories(destination: string) {
    if (!posterId || archiving) return
    setArchiving(true)
    setError('')
    try {
      await post(`${path}/actions/story_archive`, { chat_id: posterId, values: { archive: destination === 'archive' } })
      setPlacement(destination)
    } catch (failure) { setError(errorText(failure)) }
    finally { setArchiving(false) }
  }

  const current = stories?.items[index]
  const resolvedPoster = posterId ?? stories?.poster_id

  return <>
    <div className="native-tabs" role="tablist" aria-label="故事管理">
      <button type="button" role="tab" aria-selected={section === 'stories'} className={`native-tab${section === 'stories' ? ' active' : ''}`}
        onClick={() => setSection('stories')}>故事浏览</button>
      {resolvedPoster ? (
        <button type="button" role="tab" aria-selected={section === 'albums'} className={`native-tab${section === 'albums' ? ' active' : ''}`}
          onClick={() => setSection('albums')}><FolderHeart size={15} />故事相册</button>
      ) : null}
    </div>

    {section === 'stories' ? (
      <>
        <div className="story-controls"><label className="form-label">故事列表<select value={type} onChange={(event) => {
          setType(event.target.value as StoryList); setStories(null); setIndex(0); setCursor(0); setError(''); setLoading(true)
        }}><option value="active">正在展示</option><option value="profile">主页故事</option>
          {posterId === undefined ? <option value="archive">我的归档</option> : null}</select></label>
          <button className="icon-button" aria-label="上一个故事" disabled={index === 0} onClick={() => setIndex(index - 1)}><ChevronLeft size={20} /></button>
          <span className="muted">{current ? `${index + 1} / ${stories.items.length}` : '—'}</span>
          <button className="icon-button" aria-label="下一个故事" disabled={!stories || index + 1 >= stories.items.length}
            onClick={() => setIndex(index + 1)}><ChevronRight size={20} /></button>
          {stories?.next ? <button className="button secondary compact" disabled={loading} onClick={() => {
            setError(''); setLoading(true); setCursor(stories.next)
          }}>加载较早故事</button> : null}
          {posterId ? (
            <label className="form-label">此对话的故事
              <select disabled={archiving} value={placement} onChange={(event) => void moveChatStories(event.target.value)}>
                <option disabled value="">选择展示位置</option>
                <option value="main">在主列表展示</option>
                <option value="archive">移至归档</option>
              </select>
            </label>
          ) : null}
        </div>
        <Err message={error} />
        {stories && current ? <StoryPlayer key={`${stories.poster_id}:${current.story_id}`} path={path} poster={stories.poster_id}
          isOwn={posterId === undefined} summary={current}
          onDelete={() => { setStories({ ...stories, items: stories.items.filter((entry) => entry !== current) }); setIndex(Math.max(0, index - 1)) }} />
          : <Empty title={loading ? '正在加载故事…' : '这里暂无故事'} />}
      </>
    ) : resolvedPoster ? (
      <StoryAlbumsPanel path={path} chatId={resolvedPoster} availableStories={stories?.items ?? []} />
    ) : null}
  </>
}

function StoryPlayer({ path, poster, isOwn, summary, onDelete }: {
  path: string; poster: number; isOwn: boolean; summary: StorySummary; onDelete: () => void
}) {
  const [story, setStory] = useState<Story | null>(null)
  const [caption, setCaption] = useState('')
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reacted, setReacted] = useState<string | null>(null)
  const [moreReactions, setMoreReactions] = useState(false)
  const [customReaction, setCustomReaction] = useState('')
  const [showViewers, setShowViewers] = useState(false)
  const [stats, setStats] = useState<Record<string, unknown> | null>(null)
  const [loadingStats, setLoadingStats] = useState(false)
  const endpoint = `${path}/stories/${poster}/${summary.story_id}`

  useEffect(() => {
    const controller = new AbortController()
    const opened = api<Story>(endpoint, { signal: controller.signal }).then(async (result) => {
      if (controller.signal.aborted) return false
      await post(`${endpoint}/open`)
      if (!controller.signal.aborted) { setStory(result); setCaption(result.caption?.text ?? '') }
      return true
    }).catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)); return false })
    return () => { controller.abort(); void opened.then((active) => active ? post(`${endpoint}/close`).catch(() => undefined) : undefined) }
  }, [endpoint])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true); setError('')
    try { await patch(endpoint, { caption }); setEditing(false) }
    catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function reactStory(emoji: string) {
    setError('')
    try {
      await post(`${path}/actions/reaction_story`, { chat_id: poster, values: { story_id: summary.story_id, emoji } })
      setReacted(emoji)
      setMoreReactions(false)
      setCustomReaction('')
    } catch (failure) { setError(errorText(failure)) }
  }

  async function loadStats() {
    setLoadingStats(true)
    setError('')
    try {
      setStats(await post<Record<string, unknown>>(`${path}/actions/story_statistics`, {
        chat_id: poster, values: { story_id: summary.story_id },
      }))
    } catch (failure) { setError(errorText(failure)) }
    finally { setLoadingStats(false) }
  }

  if (!story) return <>{error ? <Err message={error} /> : <p className="muted">正在打开故事…</p>}</>
  const file = story.content.video?.video ?? story.content.photo?.sizes.at(-1)?.photo
  const source = file ? `/api${path}/files/${file.id}?inline=true` : ''
  const statMetrics = stats ? extractStatMetrics(stats) : []

  return <>
    <div className="story-stage">{story.content.video ? <video src={source} controls controlsList="nodownload" autoPlay playsInline /> : file
      ? <img src={source} alt="Telegram 故事图片" /> : <p>这种故事媒体需要在官方客户端中打开。</p>}</div>
    {story.music ? <audio className="message-audio" src={`/api${path}/files/${story.music.audio.id}?inline=true`} aria-label="故事配乐" controls /> : null}
    <div className="story-controls"><small className="muted">{dateLabel(summary.date)}</small>
      {story.interaction_info ? <small className="muted">{story.interaction_info.view_count} 次观看 · {story.interaction_info.reaction_count} 次回应</small> : null}
      <div className="story-reaction-bar" role="group" aria-label="故事表情回应">
        {(reacted && !STORY_REACTIONS.includes(reacted) ? [...STORY_REACTIONS, reacted] : STORY_REACTIONS).map((emoji) => (
          <button key={emoji} type="button" className={`reaction-chip${reacted === emoji ? ' active' : ''}`}
            aria-pressed={reacted === emoji} onClick={() => void reactStory(emoji)}>{emoji}</button>
        ))}
        <button type="button" aria-label="更多表情" className="reaction-chip" aria-expanded={moreReactions}
          onClick={() => setMoreReactions(!moreReactions)}><Plus size={14} /></button>
      </div>
      {isOwn ? <button type="button" className="button secondary compact" aria-expanded={showViewers} onClick={() => setShowViewers(!showViewers)}>
        <Eye size={14} />观看与互动
      </button> : null}
      <button type="button" className="button secondary compact" disabled={loadingStats} onClick={() => void loadStats()}>
        <BarChart3 size={14} />{loadingStats ? '读取中…' : '统计'}
      </button>
      {story.can_be_edited && !editing ? <button className="button secondary compact" onClick={() => setEditing(true)}>编辑说明</button> : null}
      {story.can_be_deleted ? <button className="button secondary compact" disabled={busy} onClick={() => setDeleting(!deleting)}>删除故事</button> : null}
    </div>
    {moreReactions ? <form className="story-controls" onSubmit={(event) => {
      event.preventDefault()
      if (customReaction.trim()) void reactStory(customReaction.trim())
    }}>
      <input autoFocus aria-label="其他表情" placeholder="输入一个表情" maxLength={32}
        value={customReaction} onChange={(event) => setCustomReaction(event.target.value)} />
      <button className="button primary compact" disabled={!customReaction.trim()}>发送回应</button>
    </form> : null}
    {editing ? <form className="form" onSubmit={(event) => void save(event)}><label>故事说明<textarea maxLength={1024} rows={3}
      value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
      <button className="button primary compact" disabled={busy}>保存说明</button></form> : caption ? <p>{caption}</p> : null}
    {deleting ? <div className="confirm-box"><p>确认删除这个故事？</p><button className="button danger compact" disabled={busy} onClick={() => {
      setBusy(true); void post(`${path}/actions/delete_story`, { chat_id: poster, values: { story_id: summary.story_id }, confirmed: true })
        .then(onDelete).catch((failure: unknown) => { setBusy(false); setError(errorText(failure)) })
    }}>确认删除</button></div> : null}
    {stats ? (
      <div className="native-subcard" style={{ marginTop: 10 }}>
        <strong style={{ display: 'block', fontSize: 13, marginBottom: 8 }}>故事统计</strong>
        {statMetrics.length ? (
          <div className="stats-kpi-grid">
            {statMetrics.map((metric) => (
              <div key={metric.label} className="stats-kpi-card">
                <span className="stats-kpi-label">{metric.label}</span>
                <div className="stats-kpi-val"><strong>{metric.value}</strong></div>
              </div>
            ))}
          </div>
        ) : <p className="muted" style={{ fontSize: 12 }}>暂无可用故事统计。</p>}
      </div>
    ) : null}
    {isOwn && showViewers ? <StoryViewers path={path} storyId={summary.story_id} /> : null}
    <Err message={error} />
  </>
}

function StoryViewers({ path, storyId }: { path: string; storyId: number }) {
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState('')
  const [next, setNext] = useState('')
  const [items, setItems] = useState<(StoryInteraction & { name: string })[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function names(kind: 'users' | 'chats', ids: number[]) {
      if (!ids.length) return new Map<string, string>()
      const result = await api<{ items: Choice[] }>(choiceEndpoint(path, kind, { selected: ids }), { signal })
        .catch(() => ({ items: [] }))
      return new Map(result.items.map((item) => [item.value, item.label]))
    }
    async function load() {
      setError('')
      setLoading(true)
      try {
        const result = await api<{ interactions?: StoryInteraction[]; next_offset?: string }>(`${path}/actions/story_interactions`, {
          method: 'POST', signal, body: JSON.stringify({ values: { story_id: storyId, query: query.trim(), offset } }),
        })
        const rows = result.interactions ?? []
        const [users, chats] = await Promise.all([
          names('users', rows.flatMap((row) => row.actor_id?.user_id ?? [])),
          names('chats', rows.flatMap((row) => row.actor_id?.chat_id ?? [])),
        ])
        if (signal.aborted) return
        const entries = rows.map((row) => {
          const actor = row.actor_id
          const name = actor?.user_id ? users.get(String(actor.user_id)) : chats.get(String(actor?.chat_id))
          return { ...row, name: name || '未知观看者' }
        })
        setItems((old) => offset ? [...old, ...entries] : entries)
        setNext(result.next_offset === offset ? '' : result.next_offset ?? '')
      } catch (failure) { if (!signal.aborted) setError(errorText(failure)) }
      finally { if (!signal.aborted) setLoading(false) }
    }
    const timer = window.setTimeout(() => void load(), query && !offset ? 250 : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [path, storyId, query, offset])

  return <div className="native-subcard form">
    <div className="search-field">
      <Search size={16} />
      <input aria-label="搜索观看者" value={query} placeholder="搜索观看者" onChange={(event) => {
        setQuery(event.target.value); setOffset(''); setNext(''); setItems([]); setLoading(true)
      }} />
    </div>
    <Err message={error} />
    {items.map((row, index) => <div key={index} className="native-request-row">
      <ChatAvatar path={path} name={row.name} size="sm" />
      <div className="native-request-meta">
        <strong>{row.name}</strong>
        <small>{row.interaction_date ? dateLabel(row.interaction_date) : '已查看'}</small>
      </div>
      {row.type?.chosen_reaction_type?.emoji}
    </div>)}
    {loading ? <p className="muted" role="status">正在读取互动…</p>
      : next ? <button className="button secondary compact" onClick={() => setOffset(next)}>加载更多互动</button>
      : !error && !items.length ? <p className="muted">暂无观看或互动记录。</p> : null}
  </div>
}

function StoryAlbumsPanel({ path, chatId, availableStories }: { path: string; chatId: number; availableStories: StorySummary[] }) {
  const [albums, setAlbums] = useState<StoryAlbum[]>([])
  const [loading, setLoading] = useState(true)
  const [newName, setNewName] = useState('')
  const [pickedIds, setPickedIds] = useState<number[]>([])
  const [activeAlbum, setActiveAlbum] = useState<StoryAlbum | null>(null)
  const [albumStories, setAlbumStories] = useState<{ id: number; caption?: FormattedText; date?: number }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const loadAlbums = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await post<{ albums?: StoryAlbum[] }>(`${path}/actions/story_albums`, { chat_id: chatId, values: {} })
      setAlbums(res.albums ?? [])
    } catch (failure) { setError(errorText(failure)) }
    finally { setLoading(false) }
  }, [chatId, path])

  useEffect(() => { void loadAlbums() }, [loadAlbums])

  async function openAlbum(album: StoryAlbum) {
    setActiveAlbum(album)
    setError('')
    try {
      const res = await api<{ items: { value: string; label: string; date?: number }[] }>(
        `${path}/choices?kind=album-stories&chat_id=${chatId}&album_id=${album.id}`,
      )
      setAlbumStories((res.items ?? []).map((item) => ({
        id: Number(item.value), caption: { text: item.label }, date: item.date,
      })))
    } catch (failure) { setError(errorText(failure)) }
  }

  async function createAlbum(event: FormEvent) {
    event.preventDefault()
    if (!newName.trim() || !pickedIds.length) { setError('请填写相册名称并至少勾选 1 个故事'); return }
    setBusy(true)
    setError('')
    try {
      await post(`${path}/actions/story_album_create`, {
        chat_id: chatId, values: { name: newName.trim(), story_ids: pickedIds.join(',') },
      })
      setNewName('')
      setPickedIds([])
      await loadAlbums()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  async function moveAlbum(idx: number, delta: -1 | 1) {
    const target = idx + delta
    if (target < 0 || target >= albums.length) return
    const next = albums.slice()
    ;[next[idx], next[target]] = [next[target], next[idx]]
    setAlbums(next)
    try {
      await post(`${path}/actions/story_album_order`, {
        chat_id: chatId, values: { story_album_ids: next.map((a) => a.id).join(',') },
      })
    } catch (failure) { setError(errorText(failure)); void loadAlbums() }
  }

  async function moveAlbumStory(idx: number, delta: -1 | 1) {
    if (!activeAlbum) return
    const target = idx + delta
    if (target < 0 || target >= albumStories.length) return
    const next = albumStories.slice()
    ;[next[idx], next[target]] = [next[target], next[idx]]
    setAlbumStories(next)
    try {
      await post(`${path}/actions/album_story_order`, {
        chat_id: chatId,
        values: { story_album_id: activeAlbum.id, story_ids: next.map((s) => s.id).join(',') },
      })
    } catch (failure) { setError(errorText(failure)) }
  }

  return (
    <div className="form">
      <form className="native-subcard form" onSubmit={createAlbum}>
        <div className="native-inline-create">
          <input value={newName} placeholder="输入新相册名称…" disabled={busy} onChange={(event) => setNewName(event.target.value)} />
          <button type="submit" className="button primary compact" disabled={busy || !newName.trim() || !pickedIds.length}>
            <Plus size={14} />创建相册
          </button>
        </div>
        {availableStories.length ? (
          <div className="preset-pills">
            {availableStories.map((s) => {
              const checked = pickedIds.includes(s.story_id)
              return (
                <button key={s.story_id} type="button" className={`preset-pill compact-pill${checked ? ' active' : ''}`}
                  onClick={() => setPickedIds((old) => checked ? old.filter((id) => id !== s.story_id) : [...old, s.story_id])}>
                  故事 #{s.story_id}
                </button>
              )
            })}
          </div>
        ) : <p className="muted" style={{ fontSize: 12 }}>当前列表暂无可加入相册的故事。</p>}
      </form>

      <Err message={error} />
      {loading ? <p className="muted">正在读取故事相册…</p>
        : !albums.length ? <p className="muted">暂无故事相册。</p>
        : (
          <div className="native-card-list">
            {albums.map((album, idx) => (
              <div key={album.id} className="native-topic-row">
                <button type="button" className="native-topic-link" onClick={() => void openAlbum(album)}>
                  <FolderHeart size={15} /><strong>{album.name}</strong>
                </button>
                <div className="native-topic-actions">
                  <button type="button" className="icon-button" aria-label="上移相册" disabled={idx === 0} onClick={() => void moveAlbum(idx, -1)}><ArrowUp size={14} /></button>
                  <button type="button" className="icon-button" aria-label="下移相册" disabled={idx === albums.length - 1} onClick={() => void moveAlbum(idx, 1)}><ArrowDown size={14} /></button>
                </div>
              </div>
            ))}
          </div>
        )}

      {activeAlbum ? (
        <div className="native-subcard form">
          <strong>相册「{activeAlbum.name}」内的故事顺序</strong>
          {!albumStories.length ? <p className="muted" style={{ fontSize: 12 }}>相册内暂无故事。</p> : (
            <div className="native-card-list">
              {albumStories.map((item, idx) => (
                <div key={item.id} className="native-topic-row">
                  <span style={{ flex: 1, fontSize: 13 }}>{item.caption?.text || `故事 #${item.id}`}</span>
                  <div className="native-topic-actions">
                    <button type="button" className="icon-button" aria-label="上移故事" disabled={idx === 0} onClick={() => void moveAlbumStory(idx, -1)}><ArrowUp size={14} /></button>
                    <button type="button" className="icon-button" aria-label="下移故事" disabled={idx === albumStories.length - 1} onClick={() => void moveAlbumStory(idx, 1)}><ArrowDown size={14} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
