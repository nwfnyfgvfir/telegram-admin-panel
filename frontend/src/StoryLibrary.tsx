import { useEffect, useState, type FormEvent } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { api, errorText, patch, post, type FormattedText, type Photo, type TdFile } from './api'
import { dateLabel, Empty, Err, Modal } from './ui'

type StorySummary = { story_id: number; date: number }
type StoryPage = { poster_id: number; items: StorySummary[]; next: number }
type Story = {
  id: number; can_be_edited?: boolean; can_be_deleted?: boolean; caption?: FormattedText
  content: { photo?: Photo; video?: { video: TdFile } }
  music?: { audio: TdFile }
  interaction_info?: { view_count: number; reaction_count: number }
}
type StoryList = 'active' | 'profile' | 'archive'

export function StoryLibrary({ path, posterId, posterName, onClose }: {
  path: string; posterId?: number; posterName: string; onClose: () => void
}) {
  const [type, setType] = useState<StoryList>('active')
  const [stories, setStories] = useState<StoryPage | null>(null)
  const [index, setIndex] = useState(0)
  const [cursor, setCursor] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    void api<StoryPage>(`${path}/stories?list_type=${type}&before=${cursor}${posterId ? `&poster_id=${posterId}` : ''}`, { signal: controller.signal })
      .then((result) => setStories((prior) => cursor && prior ? { ...result, items: [...prior.items, ...result.items] } : result))
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [path, posterId, type, cursor])
  const current = stories?.items[index]
  return <Modal title="故事" description={posterName} onClose={onClose} wide>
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
    </div>
    <Err message={error} />
    {stories && current ? <StoryPlayer key={`${stories.poster_id}:${current.story_id}`} path={path} poster={stories.poster_id}
      summary={current} onDelete={() => { setStories({ ...stories, items: stories.items.filter((entry) => entry !== current) }); setIndex(Math.max(0, index - 1)) }} />
      : <Empty title={loading ? '正在加载故事…' : '这里暂无故事'} />}
  </Modal>
}

function StoryPlayer({ path, poster, summary, onDelete }: { path: string; poster: number; summary: StorySummary; onDelete: () => void }) {
  const [story, setStory] = useState<Story | null>(null)
  const [caption, setCaption] = useState('')
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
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
  if (!story) return <>{error ? <Err message={error} /> : <p className="muted">正在打开故事…</p>}</>
  const file = story.content.video?.video ?? story.content.photo?.sizes.at(-1)?.photo
  const source = file ? `/api${path}/files/${file.id}?inline=true` : ''
  return <>
    <div className="story-stage">{story.content.video ? <video src={source} controls controlsList="nodownload" autoPlay playsInline /> : file
      ? <img src={source} alt="Telegram 故事图片" /> : <p>这种故事媒体需要在官方客户端中打开。</p>}</div>
    {story.music ? <audio className="message-audio" src={`/api${path}/files/${story.music.audio.id}?inline=true`} aria-label="故事配乐" controls /> : null}
    <div className="story-controls"><small className="muted">{dateLabel(summary.date)}</small>
      {story.interaction_info ? <small className="muted">{story.interaction_info.view_count} 次观看 · {story.interaction_info.reaction_count} 次回应</small> : null}
      {story.can_be_edited && !editing ? <button className="button secondary compact" onClick={() => setEditing(true)}>编辑说明</button> : null}
      {story.can_be_deleted ? <button className="button secondary compact" disabled={busy} onClick={() => setDeleting(!deleting)}>删除故事</button> : null}</div>
    {editing ? <form className="form" onSubmit={(event) => void save(event)}><label>故事说明<textarea maxLength={1024} rows={3}
      value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
      <button className="button primary compact" disabled={busy}>保存说明</button></form> : caption ? <p>{caption}</p> : null}
    {deleting ? <div className="confirm-box"><p>确认删除这个故事？</p><button className="button danger compact" disabled={busy} onClick={() => {
      setBusy(true); void post(`${path}/actions/delete_story`, { chat_id: poster, values: { story_id: summary.story_id }, confirmed: true })
        .then(onDelete).catch((failure: unknown) => { setBusy(false); setError(errorText(failure)) })
    }}>确认删除</button></div> : null}
    <Err message={error} />
  </>
}
