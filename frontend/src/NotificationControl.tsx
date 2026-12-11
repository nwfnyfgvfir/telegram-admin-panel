import { useEffect, useEffectEvent, useState } from 'react'
import { Bell, BellOff, Volume2 } from 'lucide-react'
import { api, errorText } from './api'
import { DND_SETTING, playMessageSound, readBoolFlag, registerAudioUnlock, SOUND_SETTING, writeBoolFlag } from './sound'
import { Err, Modal } from './ui'

const PAGE_SETTING = 'telegram-panel-desktop-notifications'
const PUSH_ID = 'telegram-panel-push-subscription'
const PUSH_PATH = '/notifications/push'
const ACCOUNT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
type Mode = 'off' | 'page' | 'push'

function canPush() {
  return 'serviceWorker' in navigator && 'PushManager' in window
}

function publicKey(value: string) {
  const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4))
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

async function registerSubscription(subscription: PushSubscription, signal?: AbortSignal) {
  const { endpoint, keys } = subscription.toJSON()
  return api<{ id: string }>(PUSH_PATH, { method: 'PUT', body: JSON.stringify({ endpoint, keys }), signal })
}

async function disableSubscription() {
  const id = localStorage.getItem(PUSH_ID)
  const registration = canPush() ? await navigator.serviceWorker.getRegistration('/') : undefined
  const subscription = await registration?.pushManager.getSubscription()
  if (subscription || id) {
    // The subscription can rotate while no page is open. Hash the current URL when it is available.
    const current = subscription ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(new URL(subscription.endpoint).href))), (byte) => byte.toString(16).padStart(2, '0')).join('') : id
    if (current) await api(`${PUSH_PATH}/${current}`, { method: 'DELETE' })
    if (id && current !== id) await api(`${PUSH_PATH}/${id}`, { method: 'DELETE' })
    await subscription?.unsubscribe().catch(() => undefined)
  }
  localStorage.removeItem(PUSH_ID)
}

export function NotificationControl({ demo, onAccount }: { demo: boolean; onAccount: (id: string) => void }) {
  const supported = typeof Notification !== 'undefined' && window.isSecureContext
  const [mode, setMode] = useState<Mode>(() => {
    if (!supported || Notification.permission !== 'granted') return 'off'
    if (!demo && localStorage.getItem(PUSH_ID)) return 'push'
    return localStorage.getItem(PAGE_SETTING) === '1' ? 'page' : 'off'
  })
  const [soundEnabled, setSoundEnabled] = useState(() => readBoolFlag(SOUND_SETTING, true))
  const [dnd, setDnd] = useState(() => readBoolFlag(DND_SETTING, false))
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pushActive, setPushActive] = useState(false)

  useEffect(() => { registerAudioUnlock() }, [])

  const openAccount = useEffectEvent((id: string) => { if (ACCOUNT_ID.test(id)) onAccount(id) })
  const handleIncoming = useEffectEvent((raw: string) => {
    if (dnd) return
    const notice = JSON.parse(raw) as { account: string; name: string; chat: number; silent: boolean }
    if (soundEnabled && !notice.silent) {
      playMessageSound()
    }
    if (mode === 'page' && document.hidden && supported && Notification.permission === 'granted') {
      try {
        const alert = new Notification('Telegram 新消息', {
          body: notice.name,
          tag: `telegram:${notice.account}:${notice.chat}`,
          silent: notice.silent || soundEnabled,
        })
        alert.onclick = () => { window.focus(); openAccount(notice.account); alert.close() }
      } catch { setMode('off') }
    }
  })

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const receive = (event: MessageEvent) => {
      if (event.source === navigator.serviceWorker.controller && event.data?.type === 'open-telegram-account' && typeof event.data.account === 'string') {
        openAccount(event.data.account)
      }
    }
    navigator.serviceWorker.addEventListener('message', receive)
    return () => navigator.serviceWorker.removeEventListener('message', receive)
  }, [])

  useEffect(() => {
    if (mode !== 'push' || !canPush()) return
    const controller = new AbortController()
    void navigator.serviceWorker.getRegistration('/').then(async (registration) => {
      const subscription = await registration?.pushManager.getSubscription()
      if (!subscription) {
        if (!controller.signal.aborted) setMode('off')
        return
      }
      const { id } = await registerSubscription(subscription, controller.signal)
      if (!controller.signal.aborted) { localStorage.setItem(PUSH_ID, id); setPushActive(true) }
    }).catch(() => { if (!controller.signal.aborted) setPushActive(false) })
    return () => controller.abort()
  }, [mode])

  const shouldListen = !dnd && (soundEnabled || mode === 'page')
  useEffect(() => {
    if (!shouldListen) return
    const stream = new EventSource('/api/notifications')
    stream.addEventListener('incoming', (event: MessageEvent<string>) => handleIncoming(event.data))
    return () => stream.close()
  }, [shouldListen])

  function toggleSound(next: boolean) {
    setSoundEnabled(next)
    writeBoolFlag(SOUND_SETTING, next)
    if (next && !dnd) playMessageSound(true)
  }

  function toggleDnd(next: boolean) {
    setDnd(next)
    writeBoolFlag(DND_SETTING, next)
  }

  async function change(next: Mode) {
    setBusy(true); setError('')
    try {
      if (next !== 'off' && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') {
        throw new Error('请在浏览器的站点设置中允许通知。')
      }
      if (next === 'push') {
        const config = await api<{ available: boolean; public_key: string }>(PUSH_PATH)
        if (!canPush() || !config.available) throw new Error('当前环境无法开启闭页推送。')
        const registration = await navigator.serviceWorker.register('/service-worker.js')
        if (!registration.active) await navigator.serviceWorker.ready
        const key = publicKey(config.public_key)
        let subscription = await registration.pushManager.getSubscription()
        const existing = subscription?.options.applicationServerKey
        if (subscription && (!existing || new Uint8Array(existing).some((byte, index) => byte !== key[index]) || existing.byteLength !== key.length)) {
          await subscription.unsubscribe()
          subscription = null
        }
        subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
        const { id } = await registerSubscription(subscription)
        const prior = localStorage.getItem(PUSH_ID)
        localStorage.setItem(PUSH_ID, id)
        if (prior && prior !== id) await api(`${PUSH_PATH}/${prior}`, { method: 'DELETE' })
        setPushActive(true)
      } else {
        await disableSubscription()
        setPushActive(false)
      }
      localStorage.setItem(PAGE_SETTING, next === 'page' ? '1' : '0')
      setMode(next)
      setOpen(false)
    } catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }

  const enabled = !dnd && (soundEnabled || mode === 'page' || pushActive)
  const title = dnd ? '免打扰模式已开启（点击管理通知与提示音）' : '消息通知与提示音'
  return <>
    <button type="button" className={`icon-button${dnd ? ' dnd-active' : ''}`} aria-label="桌面通知" aria-pressed={enabled}
      title={title} onClick={() => { setError(''); setOpen(true) }}>
      {enabled ? <Bell size={17} /> : <BellOff size={17} />}
    </button>
    {open ? <Modal title="消息通知与提示音" onClose={() => { if (!busy) setOpen(false) }}>
      <div className="form">
        <div className="notify-section">
          <div className="notify-section-title">提示音与免打扰</div>
          <label className="notify-toggle-row">
            <span>免打扰模式<small>开启后暂停本页新消息提示音与标签页弹窗。</small></span>
            <input type="checkbox" checked={dnd} onChange={(event) => toggleDnd(event.target.checked)} />
          </label>
          <label className="notify-toggle-row">
            <span>新消息提示音<small>自动遵循 Telegram 对话静音与静默消息设置，免打扰时无声。</small></span>
            <input type="checkbox" checked={soundEnabled} disabled={dnd} onChange={(event) => toggleSound(event.target.checked)} />
          </label>
          <div className="notify-sound-actions">
            <small className="muted">{dnd ? '当前处于免打扰模式' : soundEnabled ? '收到非静音新消息时播放提示音' : '提示音已关闭'}</small>
            <button type="button" className="button secondary compact" disabled={dnd} onClick={() => playMessageSound(true)}>
              <Volume2 size={14} />试听提示音
            </button>
          </div>
        </div>

        <p className="muted">闭页推送来自在线账号。需要持续接收的账号可设为常驻。退出管理面板或会话过期后停止推送。</p>
        {demo ? <p className="muted">演示模式可开启标签页提醒。闭页推送在正式 HTTPS 部署中可用。</p> : null}
        {!supported ? <p className="muted">当前页面非安全上下文（HTTPS/localhost），浏览器桌面通知与闭页推送不可用，页面内提示音不受影响。</p> : null}
        <button type="button" className="button primary" disabled={busy || !supported || demo || !canPush() || pushActive}
          onClick={() => void change('push')}>{pushActive ? '闭页推送已开启' : '开启闭页推送'}</button>
        <button type="button" className="button secondary" disabled={busy || !supported || mode === 'page'}
          onClick={() => void change('page')}>{mode === 'page' ? '标签页提醒已开启' : '仅开启标签页提醒'}</button>
        {supported && (mode !== 'off' || localStorage.getItem(PUSH_ID)) ? <button type="button" className="button secondary" disabled={busy}
          onClick={() => void change('off')}>关闭桌面通知</button> : null}
      </div>
      <Err message={error} />
    </Modal> : null}
  </>
}
