import { useEffect, useEffectEvent, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react'
import { ArrowUpRight, Check, Download, Globe2, ImagePlus, LoaderCircle, Radio } from 'lucide-react'
import { api, errorText, post, type Action, type ActionField, type Chat, type FormattedText, type InvoiceSource, type Message, type Notify, type Photo, type TdFile, type WebPage } from './api'
import { Empty, Err, Modal } from './ui'

const PRIVACY_LABELS: Record<string, string> = {
  userPrivacySettingShowPhoneNumber: '手机号码', userPrivacySettingShowStatus: '最后上线时间',
  userPrivacySettingShowProfilePhoto: '头像', userPrivacySettingShowLinkInForwardedMessages: '转发消息来源',
  userPrivacySettingAllowChatInvites: '群组邀请', userPrivacySettingAllowCalls: '通话权限',
  userPrivacySettingAllowFindingByPhoneNumber: '手机号可搜索性',
}

function ActionInput({ field, telegramId }: { field: ActionField; telegramId: string | null }) {
  const initial = field.name === 'user_id' && telegramId ? telegramId : field.default
  if (field.kind === 'boolean') return <label className="check-line"><input type="checkbox" name={field.name} defaultChecked={Boolean(initial)} />{field.label}</label>
  if (field.kind === 'select') return <label>{field.label}<select name={field.name} defaultValue={String(initial ?? '')}>
    {field.choices.map((choice) => <option key={choice} value={choice}>{PRIVACY_LABELS[choice] ?? choice}</option>)}</select></label>
  if (field.kind === 'textarea') return <label>{field.label}<textarea name={field.name} rows={3} defaultValue={String(initial ?? '')} required={!field.optional && initial === null} /></label>
  return <label>{field.label}<input name={field.name} type={field.kind === 'password' ? 'password' : 'text'}
    inputMode={field.kind === 'integer' || field.kind === 'int64' ? 'numeric' : undefined} autoComplete={field.kind === 'password' ? 'new-password' : 'off'}
    defaultValue={String(initial ?? '')} required={!field.optional && initial === null} /></label>
}

const DATA_LABELS: Record<string, string> = {
  id: 'ID', first_name: '名字', last_name: '姓氏', usernames: '用户名', active_usernames: '可用用户名', bio: '简介',
  user_ids: '用户 ID', can_set_password: '可设置密码', has_password: '已设置密码', email_address_pattern: '邮箱',
  device_model: '设备', system_version: '系统版本', platform: '平台', application_name: '应用名', application_version: '应用版本',
  ip_address: 'IP 地址', location: '位置', is_current: '当前会话', sessions: '设备会话', members: '成员',
  text: '内容', title: '名称', description: '说明', stories: '故事', reactions: '回应', url: '网页',
  total_count: '总数', next_offset: '下一页游标', message_id: '消息 ID', chat_id: '对话 ID',
  features: '功能', transactions: '流水', pricing: '价格', star_count: 'Stars', payment_options: '支付方式',
}

function Result({ value, onLink, depth = 0 }: { value: unknown; onLink: (url: string) => void; depth?: number }) {
  if (value === null || value === undefined) return <span className="muted">—</span>
  if (typeof value === 'boolean') return <span>{value ? '是' : '否'}</span>
  if (typeof value === 'number' || typeof value === 'string') {
    const text = String(value)
    return /^https?:\/\//i.test(text) ? <button className="text-link" onClick={() => onLink(text)}>{text}</button> : <span>{text}</span>
  }
  if (depth > 6) return <span className="muted">…</span>
  if (Array.isArray(value)) return value.length ? <ul className="result-list">{value.slice(0, 100).map((item, index) => <li key={index}><Result value={item} depth={depth + 1} onLink={onLink} /></li>)}</ul> : <span className="muted">暂无数据</span>
  const data = value as Record<string, unknown>
  const entries = Object.entries(data).filter(([key, item]) => key !== '@type' && item !== null)
  if (data['@type'] === 'ok') return <span className="positive"><Check size={15} />操作完成</span>
  if (!entries.length) return <span>{typeof data['@type'] === 'string' ? data['@type'] : '暂无数据'}</span>
  return <dl className="result-table">{entries.map(([key, item]) => <div key={key}><dt>{DATA_LABELS[key] ?? key}</dt>
    <dd><Result value={item} onLink={onLink} depth={depth + 1} /></dd></div>)}</dl>
}

export function AccountTools({ path, scope, chatId, telegramId, onClose, onChat, onMini, onStory, onLink, onLogout }: {
  path: string; scope: 'account' | 'chat'; chatId: number | null; telegramId: string | null; onClose: () => void
  onChat: (chat: Chat) => void; onMini: () => void; onStory: () => void; onLink: (url: string) => void; onLogout: () => void
}) {
  const [actions, setActions] = useState<Action[]>([])
  const [selected, setSelected] = useState<Action | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<unknown>(null)
  const [logOut, setLogOut] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void api<{ items: Action[] }>(`${path}/actions`, { signal: controller.signal }).then(({ items }) => setActions(items.filter((item) => item.scope === scope)))
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)) })
    return () => controller.abort()
  }, [path, scope])
  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected) return
    const fields = new FormData(event.currentTarget)
    const values = Object.fromEntries(selected.fields.map((field) => [
      field.name, field.kind === 'boolean' ? fields.has(field.name) : fields.get(field.name),
    ]))
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const response = await post<Record<string, unknown>>(`${path}/actions/${selected.id}`, {
        values, chat_id: chatId, confirmed: fields.has('confirm'),
      })
      if (response['@type'] === 'chat' && ['new_direct', 'new_secret', 'new_channel', 'public_chat'].includes(selected.id)) {
        onChat(response as unknown as Chat)
      } else {
        setResult(response)
      }
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title={scope === 'account' ? 'Telegram 工具' : '对话工具'} onClose={onClose} wide>
    <div className="tool-shortcuts"><button className="button secondary compact" onClick={onMini}><Globe2 size={16} />打开小程序</button>
      <button className="button secondary compact" onClick={onStory}><ImagePlus size={16} />发布故事</button>
      {scope === 'account' ? <button className="button text-danger compact" onClick={() => setLogOut(true)}>退出 Telegram 会话</button> : null}</div>
    {logOut ? <div className="confirm-box"><p>此操作将结束此面板的 Telegram 授权。</p><button className="button danger compact" onClick={onLogout}>确认退出</button>
      <button className="button secondary compact" onClick={() => setLogOut(false)}>取消</button></div> : null}
    <div className="tools-layout">
      <div className="tools-list">{actions.map((item) => <button key={item.id} className={selected?.id === item.id ? 'selected' : ''}
        onClick={() => { setSelected(item); setResult(null); setError('') }}>{item.label}</button>)}</div>
      <div className="tool-detail">{selected ? <form className="form" key={selected.id} onSubmit={run}>
        <h3>{selected.label}</h3>{selected.fields.map((field) => <ActionInput key={field.name} field={field} telegramId={selected.id === 'stars' ? telegramId : null} />)}
        {selected.confirm ? <label className="check-line"><input type="checkbox" name="confirm" required />确认执行</label> : null}
        <button className="button primary" disabled={busy}>{busy ? '处理中…' : '执行'}</button>
        <Err message={error} />{result !== null ? <div className="result">
          {selected.id === 'open_story' && isStory(result)
            ? <OpenStory path={path} story={result} /> : <Result value={result} onLink={onLink} />}
        </div> : null}
      </form> : <Empty title="选择一个操作" />}</div>
    </div>
  </Modal>
}

type StoryRecord = { id: number; poster_chat_id: number; caption?: FormattedText; content: { photo?: Photo; video?: { video: TdFile } } }

function isStory(value: unknown): value is StoryRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return record['@type'] === 'story' && typeof record.id === 'number' && typeof record.poster_chat_id === 'number'
    && !!record.content && typeof record.content === 'object'
}

function OpenStory({ path, story }: { path: string; story: StoryRecord }) {
  const { id, poster_chat_id } = story
  const [active, setActive] = useState(false)
  const [error, setError] = useState('')
  const endpoint = `${path}/stories/${poster_chat_id}/${id}`
  useEffect(() => {
    if (!active) return
    return () => { void post(`${endpoint}/close`).catch(() => undefined) }
  }, [active, endpoint])
  const file = story.content.video?.video ?? story.content.photo?.sizes.at(-1)?.photo
  if (!active) return <><button className="button secondary" onClick={() => {
    void post(`${endpoint}/open`).then(() => setActive(true)).catch((error: unknown) => setError(errorText(error)))
  }}>播放故事</button><Err message={error} /></>
  return <>
    {file ? story.content.video ? <video className="message-video" src={`/api${path}/files/${file.id}?inline=true`} controls autoPlay />
      : <img className="message-image" src={`/api${path}/files/${file.id}?inline=true`} alt="Telegram 故事图片" /> : null}
    {story.caption?.text ? <p>{story.caption.text}</p> : null}
  </>
}

export function MiniAppForm({ path, chatId, onOpen, onClose }: { path: string; chatId: number | null; onOpen: (page: WebPage) => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    try {
      onOpen(await post<WebPage>(`${path}/mini-app`, {
        bot_user_id: Number(data.get('bot_user_id')), chat_id: chatId ?? 0,
        short_name: data.get('short_name'), start_parameter: data.get('start_parameter'), write_access: data.has('write_access'),
      }))
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="打开 Telegram 小程序" onClose={onClose}>
    <form className="form" onSubmit={submit}>
      <label>机器人用户 ID<input name="bot_user_id" inputMode="numeric" pattern="[0-9]+" autoFocus required /></label>
      <label>小程序短名称<input name="short_name" placeholder="留空打开机器人的主小程序" /></label>
      <label>启动参数<input name="start_parameter" placeholder="可选" /></label>
      <label className="check-line"><input name="write_access" type="checkbox" />允许机器人向此账号发消息</label>
      <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy}><Globe2 size={16} />{busy ? '连接中…' : '通过 Resin 打开'}</button></div>
    </form>
  </Modal>
}

export function StoryForm({ path, onClose, onPosted }: { path: string; onClose: () => void; onPosted: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const file = data.get('file')
    if (!(file instanceof File) || !file.size) { setError('请选择故事媒体'); return }
    setBusy(true)
    setError('')
    try {
      const id = crypto.randomUUID()
      await api(`${path}/uploads/${id}`, { method: 'PUT', body: file, headers: { 'X-Filename': encodeURIComponent(file.name) } })
      const video = file.type.startsWith('video/')
      const duration = video ? await videoDuration(file) : 0
      await post(`${path}/stories`, {
        upload_id: id, caption: data.get('caption'), kind: file.type.startsWith('video/') ? 'video' : 'photo',
        audience: data.get('audience'), duration,
      })
      onPosted()
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="发布故事" onClose={onClose}>
    <form className="form" onSubmit={submit}>
      <label>图片或视频<input type="file" name="file" accept="image/*,video/*" required /></label>
      <label>说明<textarea name="caption" rows={3} maxLength={1024} /></label>
      <label>可见范围<select name="audience" defaultValue="contacts"><option value="contacts">联系人</option>
        <option value="close_friends">亲密好友</option><option value="everyone">所有人</option></select></label>
      <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy}><ImagePlus size={16} />{busy ? '发布中…' : '发布故事'}</button></div>
    </form>
  </Modal>
}

function videoDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    const uri = URL.createObjectURL(file)
    video.preload = 'metadata'
    video.onloadedmetadata = () => { URL.revokeObjectURL(uri); resolve(video.duration) }
    video.onerror = () => { URL.revokeObjectURL(uri); reject(new Error('无法读取视频时长')) }
    video.src = uri
  })
}

export function PollForm({ path, onClose, onSent }: { path: string; onClose: () => void; onSent: (message: Message) => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const operation = useRef(crypto.randomUUID())
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const options = String(data.get('options') ?? '').split('\n').map((item) => item.trim()).filter(Boolean)
    if (options.length < 2) { setError('至少填写两个选项'); return }
    setBusy(true)
    setError('')
    try {
      const result = await post<{ message: Message }>(`${path}/poll`, {
        question: data.get('question'), options, anonymous: data.has('anonymous'), multiple: data.has('multiple'),
        operation_id: operation.current,
      })
      onSent(result.message)
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="创建投票" onClose={onClose}><form className="form" onSubmit={submit}>
    <label>问题<input name="question" required autoFocus maxLength={300} /></label>
    <label>选项<textarea name="options" required rows={5} placeholder="每行一个选项" /></label>
    <label className="check-line"><input name="anonymous" type="checkbox" defaultChecked />匿名投票</label>
    <label className="check-line"><input name="multiple" type="checkbox" />允许多选</label>
    <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy}>发送投票</button></div>
  </form></Modal>
}

type BrowserNotice = { type: string; data?: string; id?: string; name?: string; url?: string; path?: string; slug?: string;
  message?: string; visible?: boolean; enabled?: boolean; text?: string; kind?: string; payment_id?: string }

export function BrowserWindow({ page, path, onClose, onInvoice, onNavigate, notify }: {
  page: WebPage; path: string; onClose: () => void; onInvoice: (slug: string) => void; onNavigate: (url: string) => Promise<void>; notify: Notify
}) {
  const [frame, setFrame] = useState('')
  const [error, setError] = useState('')
  const [down, setDown] = useState<{ id: string; name: string } | null>(null)
  const [link, setLink] = useState('')
  const [text, setText] = useState('')
  const [main, setMain] = useState<{ label: string; enabled: boolean } | null>(null)
  const [dialog, setDialog] = useState<BrowserNotice | null>(null)
  const [paymentReady, setPaymentReady] = useState(false)
  const [webData, setWebData] = useState<string | null>(null)
  const [status, setStatus] = useState(page.status)
  const [position, setPosition] = useState<number | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const base = `${path}/web/${page.id}`
  const receive = useEffectEvent((message: BrowserNotice) => {
    if (message.type === 'frame' && message.data) setFrame(message.data)
    if (message.type === 'error') setError(message.message ?? '网页连接失败')
    if (message.type === 'close') onClose()
    if (message.type === 'download' && message.id) setDown({ id: message.id, name: message.name ?? '网页文件' })
    if (message.type === 'open_link' && message.url) setLink(message.url)
    if (message.type === 'open_telegram' && message.path) setLink(`https://t.me${message.path}`)
    if (message.type === 'main_button') setMain(message.visible ? { label: message.text || '继续', enabled: !!message.enabled } : null)
    if (message.type === 'dialog') setDialog(message)
    if (message.type === 'invoice' && message.slug) onInvoice(message.slug)
    if (message.type === 'web_app_data' && typeof message.data === 'string') setWebData(message.data)
    if (message.type === 'payment_ready') { setPaymentReady(true); notify('付款方式已提交，可返回账单确认。') }
  })
  useEffect(() => {
    if (status !== 'queued') return
    const controller = new AbortController()
    async function poll() {
      try {
        const result = await api<{ status: 'queued' | 'ready' | 'blocked'; position: number | null; reason?: string }>(base, { signal: controller.signal })
        if (result.status === 'blocked') {
          window.clearInterval(timer)
          setError(result.reason || '网页连接条件尚未满足')
        } else {
          setPosition(result.position)
          setStatus(result.status)
        }
      } catch (error) {
        if (!controller.signal.aborted) { setError(errorText(error)); window.clearInterval(timer) }
      }
    }
    const timer = window.setInterval(() => void poll(), 1700)
    void poll()
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [base, status])
  useEffect(() => {
    if (status !== 'ready') return
    let disposed = false
    let socket: WebSocket | undefined
    const timer = window.setTimeout(() => {
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(`${protocol}//${location.host}/api${base}/stream`)
      socketRef.current = socket
      socket.onmessage = (event) => { if (!disposed) receive(JSON.parse(String(event.data)) as BrowserNotice) }
      socket.onerror = () => { if (!disposed) setError('无法连接隔离浏览器') }
      socket.onclose = () => { if (!disposed) setError((prior) => prior || '隔离浏览器连接已关闭') }
    }, 0)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      socket?.close()
      socketRef.current = null
    }
  }, [base, status])
  function close() {
    void api(base, { method: 'DELETE' }).catch(() => undefined)
    onClose()
  }
  function send(data: Record<string, unknown>) {
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify(data))
  }
  function point(event: MouseEvent<HTMLImageElement> | WheelEvent<HTMLImageElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    return { x: (event.clientX - box.left) * 1056 / box.width, y: (event.clientY - box.top) * 720 / box.height }
  }
  function keyboard(event: KeyboardEvent<HTMLImageElement>) {
    if (event.key === 'Tab' && event.altKey) return
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      send({ type: 'key', key: 'Control+a' })
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      send({ type: 'text', text: event.key })
    } else if (['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      send({ type: 'key', key: event.shiftKey && event.key === 'Tab' ? 'Shift+Tab' : event.key })
    }
  }
  return <Modal title="隔离浏览器" description={page.hostname} onClose={close} wide>
    <div className="browser-screen">{frame ? <img alt="远程网页画面" tabIndex={0}
      src={`data:image/jpeg;base64,${frame}`} onClick={(event) => { event.currentTarget.focus(); send({ type: 'click', ...point(event) }) }}
      onWheel={(event) => send({ type: 'scroll', ...point(event), dy: event.deltaY })} onKeyDown={keyboard} />
      : <div className="boot"><LoaderCircle size={22} />{status === 'queued' ? `正在排队${position ? ` · 第 ${position} 位` : ''}` : '等待隔离浏览器画面…'}</div>}</div>
    <Err message={error} />
    {down ? <a className="button secondary compact" href={`/api${base}/files/${down.id}`}><Download size={16} />{down.name}</a> : null}
    {link ? <div className="confirm-box"><span className="external-url">{link}</span><button className="button secondary compact" onClick={() => {
      if (page.kind === 'payment') send({ type: 'navigate', url: link })
      else void onNavigate(link)
      setLink('')
    }}><ArrowUpRight size={16} />打开此网页</button></div> : null}
    {dialog ? <div className="confirm-box"><p>{dialog.message}</p><button className="button primary compact" onClick={() => {
      send({ type: 'dialog', accept: true, text }); setDialog(null)
    }}>确认</button><button className="button secondary compact" onClick={() => { send({ type: 'dialog', accept: false }); setDialog(null) }}>取消</button></div> : null}
    {webData !== null ? <div className="confirm-box"><p>小程序请求向机器人提交数据。</p>
      <button className="button primary compact" onClick={() => {
        void post(`${base}/data`, { data: webData }).then(() => { notify('数据已提交给机器人'); onClose() })
          .catch((error: unknown) => setError(errorText(error)))
      }}>提交数据</button><button className="button secondary compact" onClick={() => setWebData(null)}>取消</button></div> : null}
    <div className="browser-controls"><form className="search-field" onSubmit={(event) => { event.preventDefault(); send({ type: 'text', text }); setText('') }}>
      <input aria-label="向网页输入文字" placeholder="向当前网页输入文字" value={text} onChange={(event) => setText(event.target.value)} />
      <button className="button secondary compact" type="submit" disabled={!text}>输入</button></form>
      {main ? <button className="button primary compact" disabled={!main.enabled} onClick={() => send({ type: 'main_button' })}>{main.label}</button> : null}
      {paymentReady ? <button className="button primary compact" onClick={close}>返回账单</button> : null}
    </div>
  </Modal>
}

type Payment = { id: string; pending: boolean; form: {
  type: {
    '@type': string; star_count?: number; pricing?: { star_count: number }
    payment_provider?: { '@type': string }; saved_credentials?: { id: string; title: string }[]
    invoice?: { currency: string; price_parts: { label: string; amount: number }[]; need_name?: boolean; need_email_address?: boolean; need_phone_number?: boolean; need_shipping_address?: boolean }
  }
  product_info?: { title: string }
} }
type ShippingOption = { id: string; title: string }

export function InvoiceWindow({ path, source, onClose, onWeb, notify }: {
  path: string; source: InvoiceSource; onClose: () => void; onWeb: (page: WebPage) => void; notify: Notify
}) {
  const [payment, setPayment] = useState<Payment | null>(null)
  const [options, setOptions] = useState<ShippingOption[]>([])
  const [option, setOption] = useState('')
  const [saved, setSaved] = useState('')
  const [orderReady, setOrderReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [verification, setVerification] = useState(false)
  const operation = useRef(crypto.randomUUID())
  const { chat_id, message_id, slug } = source
  useEffect(() => {
    const controller = new AbortController()
    void api<Payment>(`${path}/invoices`, {
      method: 'POST', body: JSON.stringify({ chat_id, message_id, slug }), signal: controller.signal,
    }).then(setPayment).catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)) })
    return () => controller.abort()
  }, [chat_id, message_id, path, slug])
  const method = payment?.form.type
  const info = method?.invoice
  const orderNeeded = !!(info?.need_name || info?.need_email_address || info?.need_phone_number || info?.need_shipping_address)
  const base = payment ? `${path}/invoices/${payment.id}` : ''
  async function validateOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setError('')
    try {
      const address = info?.need_shipping_address ? Object.fromEntries(['country_code', 'state', 'city', 'street_line1', 'street_line2', 'postal_code'].map((field) => [field, data.get(field) ?? ''])) : null
      const result = await post<{ shipping_options?: ShippingOption[] }>(`${base}/order`, {
        name: data.get('name') ?? '', email_address: data.get('email_address') ?? '', phone_number: data.get('phone_number') ?? '', shipping_address: address,
      })
      setOptions(result.shipping_options ?? [])
      setOrderReady(true)
    } catch (error) { setError(errorText(error)) }
  }
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const result = await post<{ success: boolean; verification_required: boolean }>(`${base}/submit`, {
        operation_id: operation.current, confirmed: true, shipping_option_id: option, saved_credentials_id: saved || null,
      })
      setSubmitted(true)
      setVerification(result.verification_required)
      notify(result.success ? 'Telegram 已确认付款' : '付款已提交，请完成验证或查询账单。')
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  async function showPage(entry: string) {
    try { onWeb(await post<WebPage>(`${base}/${entry}`)) }
    catch (error) { setError(errorText(error)) }
  }
  return <Modal title="Telegram 账单" description={payment?.form.product_info?.title} onClose={onClose}>
    {!payment ? error ? null : <div className="boot">正在获取账单…</div> : <>
      <div className="invoice-amount">
        <Radio size={18} />
        {method?.star_count ?? method?.pricing?.star_count ? `${method.star_count ?? method.pricing?.star_count} Stars` : info?.price_parts.map((part) =>
          <div key={part.label}>{part.label} · {part.amount} {info.currency} 最小货币单位</div>)}
      </div>
      {orderNeeded && !orderReady ? <form className="form" onSubmit={validateOrder}>
        {info?.need_name ? <label>收件人<input name="name" required /></label> : null}
        {info?.need_email_address ? <label>邮箱<input name="email_address" type="email" required /></label> : null}
        {info?.need_phone_number ? <label>联系电话<input name="phone_number" type="tel" required /></label> : null}
        {info?.need_shipping_address ? <div className="form-two">{[['country_code', '国家代码'], ['state', '州或省'], ['city', '城市'], ['street_line1', '街道'],
          ['street_line2', '补充地址'], ['postal_code', '邮编']].map(([field, label]) => <label key={field}>{label}<input name={field} required={!['state', 'street_line2'].includes(field)} /></label>)}</div> : null}
        <button className="button secondary" type="submit">验证订单资料</button>
      </form> : null}
      {options.length ? <label className="form-label">配送方式<select value={option} onChange={(event) => setOption(event.target.value)}>
        <option value="">请选择</option>{options.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label> : null}
      {method?.saved_credentials?.length ? <label className="form-label">付款方式<select value={saved} onChange={(event) => setSaved(event.target.value)}>
        <option value="">新付款方式</option>{method.saved_credentials.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label> : null}
      <div className="modal-actions">
        {method?.payment_provider?.['@type'] === 'paymentProviderOther' && !submitted ? <button className="button secondary" onClick={() => void showPage('provider')}>打开提供方页面</button> : null}
        {verification ? <button className="button secondary" onClick={() => void showPage('verify')}>完成付款验证</button> : null}
        <button className="button secondary" onClick={() => void api<{ confirmed: boolean }>(`${base}/status`).then((status) =>
          notify(status.confirmed ? '账单已有 Telegram 收据' : '账单暂未返回收据，请核对 Stars 流水。')).catch((error: unknown) => setError(errorText(error)))}>查询状态</button>
        <button className="button primary" disabled={busy || submitted || payment.pending || (orderNeeded && !orderReady) || (!!options.length && !option)}
          onClick={() => void submit()}>{busy ? '提交中…' : submitted ? '已提交' : payment.pending ? '待核对' : '确认付款'}</button>
      </div>
    </>}
    <Err message={error} />
  </Modal>
}
