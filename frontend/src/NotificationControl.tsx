import { useEffect, useEffectEvent, useState } from 'react'
import { Bell, BellOff } from 'lucide-react'
import { api, errorText } from './api'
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
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pushActive, setPushActive] = useState(false)

  const openAccount = useEffectEvent((id: string) => { if (ACCOUNT_ID.test(id)) onAccount(id) })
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

  useEffect(() => {
    if (mode !== 'page') return
    const stream = new EventSource('/api/notifications')
    stream.addEventListener('incoming', (event: MessageEvent<string>) => {
      if (!document.hidden || Notification.permission !== 'granted') return
      const notice = JSON.parse(event.data) as { account: string; name: string; chat: number; silent: boolean }
      try {
        const alert = new Notification('Telegram 新消息', { body: notice.name, tag: `telegram:${notice.account}:${notice.chat}`, silent: notice.silent })
        alert.onclick = () => { window.focus(); openAccount(notice.account); alert.close() }
      } catch { setMode('off') }
    })
    return () => stream.close()
  }, [mode])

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

  if (!supported) return null
  const enabled = mode === 'page' || pushActive
  return <>
    <button className="icon-button" aria-label="桌面通知" aria-pressed={enabled} title="消息通知" onClick={() => { setError(''); setOpen(true) }}>
      {enabled ? <Bell size={17} /> : <BellOff size={17} />}</button>
    {open ? <Modal title="消息通知" onClose={() => { if (!busy) setOpen(false) }}>
      <div className="form">
        <p className="muted">闭页推送来自在线账号。需要持续接收的账号可设为常驻。退出管理面板或会话过期后停止推送。</p>
        {demo ? <p className="muted">演示模式可开启标签页提醒。闭页推送在正式 HTTPS 部署中可用。</p> : null}
        <button className="button primary" disabled={busy || demo || !canPush() || pushActive}
          onClick={() => void change('push')}>{pushActive ? '闭页推送已开启' : '开启闭页推送'}</button>
        <button className="button secondary" disabled={busy || mode === 'page'}
          onClick={() => void change('page')}>{mode === 'page' ? '标签页提醒已开启' : '仅开启标签页提醒'}</button>
        {mode !== 'off' || localStorage.getItem(PUSH_ID) ? <button className="button secondary" disabled={busy} onClick={() => void change('off')}>关闭通知</button> : null}
      </div>
      <Err message={error} />
    </Modal> : null}
  </>
}
