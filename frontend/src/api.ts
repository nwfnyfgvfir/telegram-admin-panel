export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly detail?: unknown) {
    super(message)
  }
}

export async function apiResponse(path: string, options: RequestInit = {}): Promise<Response> {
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
    throw new ApiError(response.status, message, detail)
  }
  return response
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await apiResponse(path, options)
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

export type Session = { authenticated: boolean; demo: boolean; totp: boolean; username: string | null }
export type Status = 'offline' | 'online' | 'queued' | 'connecting' | 'authorization' | 'blocked' | 'worker_error'
export type Egress = { status: string; ip: string | null; checked_at: number | null; reason: string | null; ip_changes?: number }
export type Authorization = {
  '@type': string
  link?: string
  password_hint?: string
  has_recovery_email_address?: boolean
  recovery_email_address_pattern?: string
  code_info?: { email_address_pattern?: string; phone_number?: string }
}
export type Account = {
  id: string
  name: string
  grouping: string
  gateway_id: string | null
  proxy_node_id?: string | null
  telegram_id: string | null
  telegram_name: string | null
  username: string | null
  created_at: number
  pinned: boolean
  status: Status
  diagnostics_enabled: boolean
  auth?: Authorization | null
  egress: Egress | null
  reason?: string | null
  flood_until?: number | null
}
export type AccountDetail = Account & {
  device: {
    device_model: string
    system_version: string
    application_version: string
    system_language_code: string
    user_agent: string
    browser_locale: string
    source: 'tdlib' | 'persisted' | 'demo'
  } | null
}
export type Gateway = { id: string; name: string; host: string; port: number; platform: string }
export type ProxyCheck = Egress & { latency_ms: number | null }
export type ProxyNode = { id: string; name: string; protocol: string; host: string; port: number; check: ProxyCheck | null }
export type Workspace = {
  version: string
  accounts: Account[]
  gateways: Gateway[]
  proxy_nodes?: ProxyNode[]
  pending_account_cleanups: number
  limits: { accounts: number; online: number; browsers: number }
  queue: number
  active_browsers: number
}
export type FormattedText = {
  text: string
  entities?: { offset: number; length: number; type: { '@type': string; url?: string; custom_emoji_id?: string } }[]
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
  animation?: { animation: TdFile; mime_type?: string; file_name?: string }
  sticker?: { sticker: TdFile; emoji?: string; format?: { '@type': string } }
  poll?: { question: FormattedText; options: { id?: string; text: FormattedText; is_chosen?: boolean; vote_percentage?: number }[];
    allows_multiple_answers?: boolean; allows_revoting?: boolean; is_closed?: boolean; can_see_results?: boolean;
    option_order?: number[]; total_voter_count?: number; vote_restriction_reason?: object;
    type?: { '@type': string; correct_option_ids?: number[]; explanation?: FormattedText } }
  location?: { latitude: number; longitude: number }
  venue?: { title: string; address: string; location: { latitude: number; longitude: number } }
  list?: { title: FormattedText; tasks: { id: number; text: FormattedText; completion_date: number }[]; can_mark_tasks_as_done: boolean }
  contact?: { first_name: string; last_name: string; phone_number: string }
  emoji?: string
  value?: number
  show_caption_above_media?: boolean
  product_info?: { title: string; description?: FormattedText }
}
export type SenderInfo = { name: string; photo_id?: number | null }
export type Message = {
  id: number
  chat_id: number
  date: number
  is_outgoing: boolean
  sender_id?: { '@type': string; user_id?: number; chat_id?: number }
  is_pinned?: boolean
  can_be_saved?: boolean
  sending_state?: { '@type': string; error?: { message: string } }
  scheduling_state?: { '@type': string; send_date?: number }
  content: Content
  topic_id?: { '@type': string; forum_topic_id?: number }
  reply_to?: { chat_id?: number; message_id?: number; quote?: { text?: FormattedText } }
  interaction_info?: { reactions?: { reactions?: { type: { '@type'?: string; emoji?: string }; total_count: number; is_chosen: boolean }[] } }
  reply_markup?: { rows?: { text: string; type: { '@type': string; url?: string } }[][] }
}
export type Chat = {
  id: number
  title: string
  unread_count: number
  last_message?: Message
  last_read_outbox_message_id?: number
  photo?: { small?: TdFile; big?: TdFile }
  draft_message?: { input_message_text?: { text?: FormattedText } }
  type: { '@type': string; user_id?: number; supergroup_id?: number; basic_group_id?: number; is_channel?: boolean }
  view_as_topics?: boolean
  is_marked_as_unread?: boolean
  notification_settings?: { mute_for?: number; use_default_mute_for?: boolean }
  positions?: { is_pinned: boolean; list: { '@type': string; chat_folder_id?: number } }[]
}
export type ChatInfo = {
  id: number
  title: string
  kind: string
  is_channel: boolean
  view_as_topics: boolean
  muted: boolean
  mute_for: number
  photo_file_id: number | null
  username: string | null
  description: string
  member_count: number | null
  status_text: string
  invite_link: string | null
  phone_number: string | null
  is_bot: boolean
  is_verified: boolean
  user_id: number | null
  is_member?: boolean
  message_auto_delete_time?: number
}
export type ChatMember = {
  user_id: number
  name: string
  username: string | null
  photo_file_id: number | null
  is_bot: boolean
  status_text: string
  role: 'creator' | 'administrator' | 'member' | 'restricted' | 'banned'
  custom_title: string
  rights: Record<string, boolean> | null
}
export type JoinRequestItem = {
  user_id: number
  name: string
  username: string | null
  photo_file_id: number | null
  bio: string
  date: number
}
export type SponsoredMessage = { message_id: number; content: Content; sponsor?: { url?: string; info?: string }; title?: string; button_text?: string }
export type WebPage = { id: string; account_id: string; hostname: string; kind: string; status: 'ready' | 'queued' }
export type PurchaseKind = 'stars' | 'stars_gift' | 'premium_gift'
export type PurchaseQuote = { quantity: number; amount: number; currency: string }
export type InvoiceSource = { chat_id?: number; message_id?: number; slug?: string;
  purchase?: PurchaseQuote & { kind: PurchaseKind; recipient?: number; text: string } }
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
