import { ContactRound, Dices, ListChecks, MapPin } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, errorText, post, type Message } from './api'
import { Err, Modal } from './ui'

const choices = [
  { kind: 'location', label: '发送位置', icon: MapPin },
  { kind: 'contact', label: '发送联系人', icon: ContactRound },
  { kind: 'dice', label: '发送骰子', icon: Dices },
  { kind: 'checklist', label: '发送任务清单', icon: ListChecks },
] as const

export function MessageContentForm({ path, topic, reply, onClose, onSent }: {
  path: string; topic: number | null; reply: number | null; onClose: () => void; onSent: (message: Message) => void
}) {
  const [kind, setKind] = useState<(typeof choices)[number]['kind']>('location')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef<string | null>(null)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    let fields: object
    switch (kind) {
      case 'location':
        fields = { latitude: Number(data.get('latitude')), longitude: Number(data.get('longitude')) }
        break
      case 'contact':
        fields = { first_name: data.get('first_name'), last_name: data.get('last_name'), phone: data.get('phone') }
        break
      case 'dice':
        fields = { emoji: data.get('emoji') }
        break
      case 'checklist': {
        const tasks = String(data.get('tasks') ?? '').split('\n').map((task) => task.trim()).filter(Boolean)
        if (tasks.length < 1 || tasks.length > 30 || tasks.some((task) => task.length > 120)) {
          setError('请填写 1 至 30 个任务，每个任务至多 120 字'); return
        }
        fields = { title: data.get('title'), tasks, others_can_mark: data.has('others_can_mark') }
        break
      }
    }
    setBusy(true)
    setError('')
    try {
      const result = await post<{ message: Message }>(`${path}/message-content`, {
        operation_id: operation.current ??= crypto.randomUUID(), forum_topic: topic, reply_id: reply, content: { kind, ...fields },
      })
      onSent(result.message)
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="更多消息类型" onClose={() => { if (!busy) onClose() }}>
    <div className="message-kind-list" aria-label="消息类型">
      {choices.map((choice) => <button className="button secondary compact" key={choice.kind} disabled={busy} aria-pressed={kind === choice.kind}
        onClick={() => { setKind(choice.kind); operation.current = null; setError('') }}><choice.icon size={16} />{choice.label}</button>)}
    </div>
    <form className="form" onSubmit={(event) => void submit(event)} onChange={() => { operation.current = null }}>
      {kind === 'location' ? <div className="paired-fields">
        <label>纬度<input name="latitude" type="number" step="any" min={-90} max={90} placeholder="31.2304" required disabled={busy} /></label>
        <label>经度<input name="longitude" type="number" step="any" min={-180} max={180} placeholder="121.4737" required disabled={busy} /></label>
      </div> : kind === 'contact' ? <>
        <div className="paired-fields">
          <label>名字<input name="first_name" required maxLength={64} disabled={busy} /></label>
          <label>姓氏<input name="last_name" maxLength={64} disabled={busy} /></label>
        </div>
        <label>电话号码<input name="phone" type="tel" required placeholder="+8613800000000" pattern="\+[1-9][0-9]{4,14}" disabled={busy} /></label>
      </> : kind === 'dice' ? <label>骰子类型<select name="emoji" disabled={busy}>
        <option value="🎲">🎲 骰子</option><option value="🎯">🎯 飞镖</option><option value="🏀">🏀 篮球</option>
        <option value="⚽">⚽ 足球</option><option value="🎳">🎳 保龄球</option><option value="🎰">🎰 拉霸机</option>
      </select></label> : <>
        <label>清单标题<input name="title" maxLength={255} required disabled={busy} /></label>
        <label>任务<textarea name="tasks" rows={4} placeholder="每行一项" required disabled={busy} /></label>
        <label className="check-line"><input name="others_can_mark" type="checkbox" disabled={busy} />允许其他成员勾选</label>
      </>}
      <Err message={error} />
      <div className="modal-actions"><button className="button primary" disabled={busy}>{busy ? '提交中…' : '发送'}</button></div>
    </form>
  </Modal>
}

export function ReactionPicker({ path, message, onReact, onClose }: {
  path: string; message: Message; onReact: (emoji: string) => Promise<boolean>; onClose: () => void
}) {
  const [options, setOptions] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const url = `${path}/chats/${message.chat_id}/messages/${message.id}/reaction-options`
  useEffect(() => {
    const controller = new AbortController()
    void api<{ emojis: string[]; unavailable: boolean }>(url, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setOptions(result.unavailable ? [] : result.emojis)
    }).catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)) })
    return () => controller.abort()
  }, [url])
  const chosen = new Set(message.interaction_info?.reactions?.reactions?.flatMap((item) => item.is_chosen && item.type.emoji ? [item.type.emoji] : []))
  const emojis = Array.from(new Set([...(options ?? []), ...chosen]))
  async function choose(emoji: string) {
    if (busy) return
    setBusy(true)
    if (await onReact(emoji)) onClose()
    else setBusy(false)
  }
  return <Modal title="选择消息反应" onClose={onClose}>
    <Err message={error} />
    {emojis.length ? <div className="reaction-options">{emojis.map((emoji) => <button key={emoji} className="button secondary"
      aria-label={chosen.has(emoji) ? `撤销反应 ${emoji}` : `添加反应 ${emoji}`} aria-pressed={chosen.has(emoji)}
      disabled={busy} onClick={() => void choose(emoji)}>{emoji}</button>)}</div>
      : !error ? <p role="status">{options ? '此消息没有可用的普通表情反应。' : '正在加载表情反应…'}</p> : null}
  </Modal>
}
