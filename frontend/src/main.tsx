import { StrictMode, Suspense, lazy, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Activity, ArrowRight, ArrowUpRight, Cable, CheckCircle2, ChevronRight, CircleAlert, HardDrive, Layers3, LogOut, Menu, MessageCircle, Network, PanelLeftClose, PanelLeftOpen, RefreshCw, X } from 'lucide-react'
import { Accounts, AccountEditor } from './Accounts'
import { Gateways } from './Gateways'
import { NotificationControl } from './NotificationControl'
import { AdminSecurity } from './AdminSecurity'
import { ProxyNodes } from './ProxyNodes'
import { Storage } from './Storage'
import { ThemeControl, useTheme } from './ThemeControl'
import { api, errorText, post, type Account, type Notify, type Session, type Workspace } from './api'
import { Avatar, Err } from './ui'
import './styles.css'

const Chats = lazy(() => import('./Chats'))
const logoMark = new URL('./assets/workspace-logo.png', import.meta.url).href
const GITHUB_REPO_URL = 'https://github.com/nwfnyfgvfir/telegram-admin-panel'
type View = 'accounts' | 'chats' | 'gateways' | 'nodes' | 'storage'
const NAV = [
  { key: 'accounts', name: '账号管理', icon: Layers3 },
  { key: 'chats', name: 'Telegram 对话', icon: MessageCircle },
  { key: 'storage', name: '存储空间', icon: HardDrive },
  { key: 'gateways', name: 'Resin 网关', icon: Cable },
  { key: 'nodes', name: '代理节点池', icon: Network },
] satisfies { key: View; name: string; icon: typeof Layers3 }[]

function GitHubIcon({ size = 17 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
  </svg>
}

function Brand() {
  return <div className="brand"><img className="brand-icon" src={logoMark} width={43} height={43} alt="" />
    <div><strong>会话工作台</strong><small>Telegram 管理面板</small></div></div>
}

function WorkspaceNav({ view, onNavigate }: { view: View; onNavigate: (view: View) => void }) {
  return <nav aria-label="工作台导航">{NAV.map(({ key, name, icon: Icon }) => <button key={key} type="button"
    className={`nav-button ${view === key ? 'active' : ''}`} aria-label={name} title={name}
    aria-current={view === key ? 'page' : undefined} onClick={() => onNavigate(key)}>
    <Icon size={19} /><span>{name}</span>{view === key ? <ChevronRight size={15} className="nav-arrow" /> : null}
  </button>)}</nav>
}

function SignIn({ demo, totp, onSignIn }: { demo: boolean; totp: boolean; onSignIn: (session: Session) => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      onSignIn(await post<Session>('/session', { username: fields.get('username'), password: fields.get('password'), code: fields.get('code') ?? '' }))
    } catch (error) {
      setError(errorText(error))
      void api<Session>('/session').then(onSignIn).catch(() => undefined)
    } finally { setBusy(false) }
  }
  return <main className="sign-in"><div className="sign-in-aside"><Brand /><div className="sign-in-art"><img src={logoMark} alt="" /></div></div>
    <div className="sign-in-body"><div className="sign-in-card"><h1>登录工作台</h1><p>{demo ? '演示环境使用本地示例账号。' : '使用管理员凭据继续。'}</p>
      <form className="form" onSubmit={authenticate}>
        <label>用户名<input name="username" autoComplete="username" required autoFocus defaultValue={demo ? 'admin' : undefined} /></label>
        <label>密码<input name="password" type="password" autoComplete="current-password" required defaultValue={demo ? 'demo-workspace' : undefined} /></label>
        {totp && <label>动态验证码<input name="code" required inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}" /></label>}
        <Err message={error} /><button className="button primary" disabled={busy}>{busy ? '登录中…' : '登录'}<ArrowRight size={17} /></button>
      </form></div></div></main>
}

function App() {
  const appearance = useTheme()
  const [session, setSession] = useState<Session | null>(null)
  const [data, setData] = useState<Workspace | null>(null)
  const [view, setView] = useState<View>('accounts')
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const autoCollapsedForChats = useRef(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const mobileNav = useRef<HTMLDialogElement>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [editor, setEditor] = useState<Account | 'new' | null>(null)
  const [bootError, setBootError] = useState('')
  const [toast, setToast] = useState<{ message: string; kind: 'info' | 'error' } | null>(null)
  const [notificationAccount, setNotificationAccount] = useState(() => new URLSearchParams(location.search).get('account'))
  const notify: Notify = useCallback((message, kind = 'info') => setToast({ message, kind }), [])

  const getSession = useCallback(async () => {
    try { setSession(await api<Session>('/session')); setBootError('') }
    catch (error) { setBootError(errorText(error)) }
  }, [])
  useEffect(() => { void getSession() }, [getSession])
  useEffect(() => {
    const clear = () => {
      mobileNav.current?.close()
      setMobileNavOpen(false)
      setSession((prior) => prior ? { ...prior, authenticated: false } : prior)
      setData(null)
      void getSession()
    }
    window.addEventListener('panel-session-expired', clear)
    return () => window.removeEventListener('panel-session-expired', clear)
  }, [getSession])
  useEffect(() => {
    const mobile = window.matchMedia('(max-width: 800px), (max-width: 980px) and (max-height: 540px) and (pointer: coarse)')
    const closeOnDesktop = () => { if (!mobile.matches) mobileNav.current?.close() }
    mobile.addEventListener('change', closeOnDesktop)
    return () => mobile.removeEventListener('change', closeOnDesktop)
  }, [])
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try { setData(await api<Workspace>('/state', { signal })) }
    catch (error) { if (!signal?.aborted) notify(errorText(error), 'error') }
  }, [notify])
  const authenticated = session?.authenticated ?? false
  useEffect(() => {
    if (!authenticated || !data || !notificationAccount) return
    const account = data.accounts.find((candidate) => candidate.id === notificationAccount)
    if (account) { mobileNav.current?.close(); setFocus(account.id); navigateTo('chats') }
    const address = new URL(location.href)
    address.searchParams.delete('account')
    if (address.href !== location.href) history.replaceState(history.state, '', address.href)
    setNotificationAccount(null)
  }, [authenticated, data, notificationAccount])
  useEffect(() => {
    if (!authenticated) return
    const controller = new AbortController()
    void refresh(controller.signal)
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(controller.signal) }, 3500)
    return () => { window.clearInterval(timer); controller.abort() }
  }, [authenticated, refresh])
  useEffect(() => {
    if (!toast) return
    const timeout = window.setTimeout(() => setToast(null), 4200)
    return () => window.clearTimeout(timeout)
  }, [toast])

  async function logOut() {
    try {
      await api('/session', { method: 'DELETE' })
      mobileNav.current?.close()
      setMobileNavOpen(false)
      setSession((prior) => prior ? { ...prior, authenticated: false } : prior)
      setData(null)
      setFocus(null)
      setEditor(null)
    } catch (error) { notify(errorText(error), 'error') }
  }
  function navigateTo(next: View) {
    if (next === 'chats' && view !== 'chats') {
      if (!sidebarCollapsed) {
        autoCollapsedForChats.current = true
        setSidebarCollapsed(true)
      }
    } else if (next !== 'chats' && view === 'chats' && autoCollapsedForChats.current) {
      autoCollapsedForChats.current = false
      setSidebarCollapsed(false)
    }
    setView(next)
  }
  function openAccount(account: Account) { setFocus(account.id); navigateTo('chats') }

  if (!session) return <div className="boot"><Layers3 size={29} />{bootError ? <><Err message={bootError} /><button className="button secondary" onClick={() => void getSession()}>重试</button></> : '连接管理面板…'}</div>
  if (!session.authenticated) return <SignIn demo={session.demo} totp={session.totp} onSignIn={setSession} />
  const nav = NAV.find((item) => item.key === view)!
  const sidebarLabel = sidebarCollapsed ? '展开侧栏' : '收起侧栏'
  const editingAccount = editor && editor !== 'new' ? data?.accounts.find(({ id }) => id === editor.id) ?? editor : undefined
  return <div className={`workspace${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
    <aside className="sidebar" id="workspace-sidebar">
      <Brand />
      <WorkspaceNav view={view} onNavigate={navigateTo} />
      <div className="sidebar-bottom">
        <div className="runtime-marker"><Activity size={15} /><div><strong>{session.demo ? '演示环境' : '自托管工作台'}</strong><small>{session.demo ? '示例数据仅供预览' : '单管理员'}</small></div></div>
        <a className="sidebar-repo-link" href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer"
          title="GitHub 仓库" aria-label="GitHub 仓库">
          <GitHubIcon size={16} /><span>GitHub 仓库</span><ArrowUpRight size={13} className="sidebar-repo-ext" />
        </a>
      </div>
    </aside>
    <dialog ref={mobileNav} id="workspace-mobile-nav" className="mobile-nav" aria-label="主菜单"
      onClose={() => setMobileNavOpen(false)} onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
      <div className="mobile-nav-body">
        <div className="mobile-nav-heading"><Brand />
          <button type="button" className="icon-button" aria-label="关闭主菜单" onClick={() => mobileNav.current?.close()}><X size={21} /></button>
        </div>
        <WorkspaceNav view={view} onNavigate={(next) => {
          mobileNav.current?.close()
          if (view !== next) window.scrollTo(0, 0)
          navigateTo(next)
        }} />
        <div className="mobile-nav-footer">
          <a className="sidebar-repo-link" href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer"
            title="GitHub 仓库" aria-label="GitHub 仓库">
            <GitHubIcon size={16} /><span>GitHub 仓库</span><ArrowUpRight size={13} className="sidebar-repo-ext" />
          </a>
          <div className="mobile-nav-account"><Avatar name={session.username || '管理员'} small />
            <strong>{session.username || '管理员'}</strong>
            <button type="button" className="icon-button" aria-label="退出管理面板" title="退出管理面板" onClick={() => void logOut()}><LogOut size={18} /></button>
          </div>
        </div>
      </div>
    </dialog>
    <div className="main-column">
      <header className="topbar">
        <div className="breadcrumb">
          <button type="button" className="icon-button mobile-nav-trigger" aria-label="打开主菜单" title="打开主菜单"
            aria-haspopup="dialog" aria-controls="workspace-mobile-nav" aria-expanded={mobileNavOpen} onClick={() => {
              if (!mobileNav.current || mobileNav.current.open) return
              mobileNav.current.showModal()
              setMobileNavOpen(true)
            }}><Menu size={22} /></button>
          <button type="button" className="icon-button sidebar-toggle" title={sidebarLabel} aria-label={sidebarLabel} aria-controls="workspace-sidebar"
            aria-expanded={!sidebarCollapsed} onClick={() => {
              autoCollapsedForChats.current = false
              setSidebarCollapsed((collapsed) => !collapsed)
            }}>
            {sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button><span className="breadcrumb-root">工作台</span><ChevronRight size={14} className="breadcrumb-root" /><strong>{nav.name}</strong>
          {data?.version ? <span className="app-version" title="面板版本">v{data.version}</span> : null}
        </div>
        <div className="top-actions">
          {!session.demo && <AdminSecurity onChange={(totp) => setSession((prior) => prior && { ...prior, totp })} />}
          <a className="icon-button" href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer"
            aria-label="GitHub 仓库" title="GitHub 仓库"><GitHubIcon size={17} /></a>
          <button className="icon-button" aria-label="刷新工作台" title="刷新工作台" onClick={() => void refresh()}><RefreshCw size={17} /></button>
          <NotificationControl demo={session.demo} onAccount={setNotificationAccount} />
          <ThemeControl {...appearance} />
          <span className="top-divider" /><div className="top-account"><Avatar name={session.username || '管理员'} small /><span className="admin-name">{session.username}</span>
            <button className="icon-button" aria-label="退出管理面板" title="退出管理面板" onClick={() => void logOut()}><LogOut size={17} /></button></div></div>
      </header>
      <main className={`main-content ${view === 'chats' ? 'chat-content' : ''}`}>
        {data ? view === 'accounts' ? <Accounts data={data} demo={session.demo} onNew={() => setEditor('new')} onOpen={openAccount} onDetails={setEditor} onChange={() => void refresh()} notify={notify} />
          : view === 'storage' ? <Storage accounts={data.accounts} preferred={focus} onOpen={openAccount} />
          : view === 'gateways' ? <Gateways data={data} onChange={() => void refresh()} notify={notify} />
          : view === 'nodes' ? <ProxyNodes data={data} onChange={() => void refresh()} notify={notify} />
          : <Suspense fallback={<div className="boot">加载对话…</div>}><Chats data={data} selected={focus} onSelect={setFocus} notify={notify} onAccountSettings={setEditor} /></Suspense>
          : <div className="boot">加载工作台…</div>}
      </main>
      {data && editor ? <AccountEditor key={editor === 'new' ? 'new' : editor.id} account={editingAccount} demo={session.demo}
        gateways={data.gateways} nodes={data.proxy_nodes ?? []} onClose={() => setEditor(null)} onSaved={() => void refresh()} notify={notify} /> : null}
    </div>
    {toast ? <div className={`toast ${toast.kind === 'error' ? 'toast-error' : ''}`} role="status">
      {toast.kind === 'error' ? <CircleAlert size={18} /> : <CheckCircle2 size={18} />}<span>{toast.message}</span>
      <button className="icon-button" aria-label="关闭提示" onClick={() => setToast(null)}><X size={16} /></button>
    </div> : null}
  </div>
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
