export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers)
  headers.set('X-Panel-Request', '1')
  if (typeof options.body === 'string') headers.set('Content-Type', 'application/json')
  const response = await fetch(`/api${path}`, { ...options, headers })
  if (!response.ok) {
    if (response.status === 401 && path !== '/session') window.dispatchEvent(new Event('panel-session-expired'))
    const raw = await response.json().catch(() => ({})) as { detail?: unknown }
    const detail = raw.detail
    const message = typeof detail === 'string' ? detail
      : detail && typeof detail === 'object' && 'message' in detail ? String(detail.message)
        : '请求失败，请检查连接或输入。'
    throw new ApiError(response.status, message)
  }
  return response.json() as Promise<T>
}

export function post<T>(path: string, body: object = {}) {
  return api<T>(path, { method: 'POST', body: JSON.stringify(body) })
}

export function patch<T>(path: string, body: object) {
  return api<T>(path, { method: 'PATCH', body: JSON.stringify(body) })
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : '操作暂时不可用'
}

export type Session = { authenticated: boolean; demo: boolean; username: string | null }
export type Status = 'offline' | 'online' | 'queued' | 'connecting' | 'authorization' | 'blocked'
export type Egress = { status: string; ip: string | null; checked_at: number | null; reason: string | null }
export type Authorization = {
  '@type': string
  link?: string
  password_hint?: string
  code_info?: { email_address_pattern?: string; phone_number?: string }
}
export type Account = {
  id: string
  name: string
  grouping: string
  gateway_id: string | null
  telegram_id: string | null
  telegram_name: string | null
  username: string | null
  created_at: number
  pinned: boolean
  status: Status
  auth?: Authorization | null
  egress: Egress | null
  reason?: string | null
  flood_until?: number | null
}
export type Gateway = { id: string; name: string; host: string; port: number; admin_url: string; platform: string }
export type Workspace = {
  accounts: Account[]
  gateways: Gateway[]
  limits: { accounts: number; online: number; browsers: number }
  queue: number
  active_browsers: number
}
export type FormattedText = {
  text: string
  entities?: { offset: number; length: number; type: { '@type': string; url?: string } }[]
}
export type TdFile = { id: number; size: number }
export type Photo = { sizes: { type: string; width: number; height: number; photo: TdFile }[] }
export type Content = {
  '@type': string
  text?: FormattedText
  caption?: FormattedText
  photo?: Photo
  document?: { document: TdFile; file_name: string }
  video?: { video: TdFile }
  audio?: { audio: TdFile; title?: string; file_name?: string }
  voice_note?: { voice: TdFile }
  animation?: { animation: TdFile }
  sticker?: { sticker: TdFile; emoji?: string }
  poll?: { question: FormattedText; options: { text: FormattedText; is_chosen?: boolean; vote_percentage?: number }[];
    allows_multiple_answers?: boolean; is_closed?: boolean; can_see_results?: boolean }
  location?: { latitude: number; longitude: number }
  contact?: { first_name: string; last_name: string; phone_number: string }
  product_info?: { title: string; description?: FormattedText }
}
export type Message = {
  id: number
  chat_id: number
  date: number
  is_outgoing: boolean
  can_be_saved?: boolean
  sending_state?: { '@type': string; error?: { message: string } }
  content: Content
  reply_to?: { message_id?: number; quote?: { text?: FormattedText } }
  interaction_info?: { reactions?: { reactions?: { type: { emoji?: string }; total_count: number; is_chosen: boolean }[] } }
  reply_markup?: { rows?: { text: string; type: { '@type': string } }[][] }
}
export type Chat = {
  id: number
  title: string
  unread_count: number
  last_message?: Message
  type: { '@type': string; user_id?: number; is_channel?: boolean }
  view_as_topics?: boolean
}
export type SponsoredMessage = { message_id: number; content: Content; sponsor?: { name?: string }; title?: string }
export type WebPage = { id: string; account_id: string; hostname: string; kind: string; status: 'ready' | 'queued' }
export type InvoiceSource = { chat_id?: number; message_id?: number; slug?: string }
export type ActionField = {
  name: string
  label: string
  kind: string
  default: string | boolean | number | null
  choices: string[]
  optional: boolean
}
export type Action = { id: string; label: string; scope: 'account' | 'chat'; confirm: boolean; fields: ActionField[] }
export type Notify = (message: string, kind?: 'info' | 'error') => void
