import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { api, ApiError, errorText } from './api'

type DraftValue = { text: string; format: 'plain' | 'markdown'; reply_id: number | null }
type ServerDraft = DraftValue & { revision: string; unsupported: boolean }
type DraftView = {
  value: DraftValue
  status: 'loading' | 'ready' | 'saving' | 'failed' | 'conflict'
  loaded: boolean
  unsupported: boolean
  error: string
  awaitingSend: boolean
}

const blank: DraftValue = { text: '', format: 'plain', reply_id: null }
const initial: DraftView = { value: blank, status: 'loading', loaded: false, unsupported: false, error: '', awaitingSend: false }
const idleSubscribe = () => () => undefined
const idleSnapshot = () => initial

export function draftPath(accountPath: string, chat: number, topic: number | null) {
  return `${accountPath}/chats/${chat}/draft${topic ? `?forum_topic=${topic}` : ''}`
}

export class CloudDraft {
  private snapshot = initial
  private listeners = new Set<() => void>()
  private base: ServerDraft | null = null
  private local: DraftValue | null = null
  private pending: DraftValue | null = null
  private conflict: ServerDraft | null = null
  private writing = false
  private reading: Promise<void> | null = null
  private refreshQueued = false
  private timer: number | undefined
  private generation = 0
  private submitted: { message: number; mark: number } | null = null

  constructor(private readonly path: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = () => this.snapshot

  private show(status: DraftView['status'], error = '') {
    this.snapshot = {
      value: this.local ?? this.base ?? blank, status, error,
      loaded: Boolean(this.base), unsupported: Boolean(this.base?.unsupported && !this.pending),
      awaitingSend: this.submitted?.mark === this.generation,
    }
    this.listeners.forEach((listener) => listener())
  }

  refresh() {
    if (this.reading || this.writing) { this.refreshQueued = true; return this.reading }
    this.reading = this.readLatest()
    return this.reading
  }

  private async readLatest() {
    const base = this.base
    try {
      const latest = await api<ServerDraft>(this.path)
      if (this.base !== base || this.writing) return
      if (this.pending && base?.revision !== latest.revision) {
        this.conflict = latest
        this.show('conflict')
      } else if (!this.pending) {
        if (base?.revision !== latest.revision) { this.local = null; this.generation += 1 }
        this.base = latest
        this.show('ready')
      }
    } catch (error) {
      if (!base) this.show('failed', errorText(error))
    } finally {
      this.reading = null
      this.refreshIfQueued()
    }
  }

  private refreshIfQueued() {
    if (!this.refreshQueued || this.reading || this.writing) return
    this.refreshQueued = false
    void this.refresh()
  }

  change(value: Partial<DraftValue>) {
    if (!this.base || this.snapshot.unsupported) return
    this.queue({ ...this.snapshot.value, ...value })
  }

  private queue(value: DraftValue) {
    this.pending = { text: value.text, format: value.format, reply_id: value.reply_id }
    this.local = this.pending
    this.generation += 1
    this.show(this.conflict ? 'conflict' : 'saving')
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => { void this.flush() }, 500)
  }

  async seed(text: string) {
    if (!this.base) await this.refresh()
    if (this.base?.revision === 'empty' && !this.pending) this.change({ text })
  }

  async replyTo(message: number) {
    if (!this.base) await this.refresh()
    this.change({ reply_id: message })
  }

  async flush() {
    window.clearTimeout(this.timer)
    if (!this.base || !this.pending || this.conflict || this.writing) return
    const sent = this.pending
    this.writing = true
    this.show('saving')
    try {
      this.base = await api<ServerDraft>(this.path, {
        method: 'PUT', keepalive: true,
        body: JSON.stringify({ ...sent, revision: this.base.revision, replace_unsupported: this.base.unsupported }),
      })
      if (this.pending === sent) this.pending = null
      this.show(this.pending ? 'saving' : 'ready')
    } catch (error) {
      const detail = error instanceof ApiError && error.status === 409 ? error.detail as { draft?: ServerDraft } : null
      this.conflict = detail?.draft ?? null
      this.show(this.conflict ? 'conflict' : 'failed', errorText(error))
    } finally {
      this.writing = false
      if (this.pending && this.snapshot.status === 'saving') void this.flush()
      this.refreshIfQueued()
    }
  }

  resolve(keepLocal: boolean) {
    if (!this.conflict) return
    this.base = this.conflict
    this.conflict = null
    this.generation += 1
    if (keepLocal) void this.flush()
    else { this.pending = null; this.local = null; this.show('ready') }
  }

  discardUnsupported() {
    if (!this.base?.unsupported || this.conflict || this.writing) return
    this.queue(blank)
    void this.flush()
  }

  sendMark() {
    return this.base && !this.snapshot.unsupported && !this.conflict ? this.generation : null
  }

  awaitSend(message: number, mark: number | null | undefined) {
    if (mark == null || mark !== this.sendMark()) return
    this.submitted = { message, mark }
    this.show(this.snapshot.status, this.snapshot.error)
  }

  finishSend(message: number, sent: boolean) {
    if (this.submitted?.message !== message) return false
    const { mark } = this.submitted
    this.submitted = null
    if (sent) this.clearAfterSend(mark)
    this.show(this.snapshot.status, this.snapshot.error)
    return true
  }

  clearAfterSend(mark: number | null | undefined) {
    if (mark !== this.sendMark() || mark == null) return
    if (this.snapshot.value.text || this.snapshot.value.reply_id) {
      this.queue(blank)
      void this.flush()
    }
  }
}

export function useCloudDraft(entries: Map<string, CloudDraft>, path: string | null) {
  const entry = useMemo(() => findDraft(entries, path), [entries, path])
  const view = useSyncExternalStore(entry?.subscribe ?? idleSubscribe, entry?.getSnapshot ?? idleSnapshot)
  useEffect(() => {
    if (!entry) return
    const flush = () => { void entry.flush() }
    const refresh = () => { void entry.refresh() }
    const hide = () => { if (document.visibilityState === 'hidden') flush() }
    refresh()
    window.addEventListener('pagehide', flush)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', hide)
      flush()
    }
  }, [entry])
  return { entry, view }
}

export function findDraft(entries: Map<string, CloudDraft>, path: string | null) {
  if (!path) return null
  let entry = entries.get(path)
  if (!entry) { entry = new CloudDraft(path); entries.set(path, entry) }
  return entry
}
