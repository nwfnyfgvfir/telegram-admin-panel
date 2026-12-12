import { useState } from 'react'
import {
  Ban,
  Bookmark,
  Check,
  ChevronDown,
  Compass,
  Contact,
  FolderCog,
  Globe,
  Globe2,
  Image,
  ImagePlus,
  KeyRound,
  Laptop,
  Link2,
  Lock,
  LogOut,
  Megaphone,
  MessageSquarePlus,
  Radio,
  Settings2,
  Shield,
  Sparkles,
  Terminal,
  UserCircle,
  UserPlus,
  Users,
  Wrench,
  X,
} from 'lucide-react'
import type { AccountPage } from './AccountTools'
import type { Account } from './api'
import { ChatAvatar, dateLabel, ExitValue, StatusPill } from './ui'

export function TelegramDrawer({
  account,
  accounts,
  diagnosticsEnabled,
  changingDiagnostics,
  onClose,
  onSelectAccount,
  onSavedMessages,
  onOpenPanel,
  onStoryLibrary,
  onStory,
  onMini,
  onAccountSettings,
  onToggleDiagnostics,
  onLogout,
}: {
  account: Account
  accounts: Account[]
  diagnosticsEnabled: boolean
  changingDiagnostics: boolean
  onClose: () => void
  onSelectAccount: (id: string) => void
  onSavedMessages: () => void
  onOpenPanel: (panel: AccountPage) => void
  onStoryLibrary: () => void
  onStory: () => void
  onMini: () => void
  onAccountSettings: () => void
  onToggleDiagnostics: () => void
  onLogout: () => void
}) {
  const [accountsExpanded, setAccountsExpanded] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)

  function openPanel(panel: AccountPage) {
    onClose()
    onOpenPanel(panel)
  }

  const subtitle = account.username
    ? `@${account.username}`
    : account.telegram_name || account.grouping || 'Telegram 账号'

  return (
    <div className="tg-drawer-overlay">
      <div className="tg-drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside className="tg-drawer" role="dialog" aria-modal="true" aria-label="Telegram 菜单">
        <div className="tg-drawer-hero">
          <div className="tg-drawer-hero-top">
            <ChatAvatar path={`/accounts/${account.id}`} name={account.name} fileId={account.photo_file_id} size="sm" />
            <div className="tg-drawer-hero-right">
              <StatusPill status={account.status} />
              <button type="button" className="icon-button" aria-label="关闭菜单" onClick={onClose}>
                <X size={18} />
              </button>
            </div>
          </div>
          <button
            type="button"
            className="tg-drawer-account-toggle"
            aria-expanded={accountsExpanded}
            onClick={() => setAccountsExpanded((open) => !open)}
          >
            <span className="tg-drawer-account-text">
              <strong>{account.name}</strong>
              <small>{subtitle}</small>
            </span>
            <ChevronDown size={17} className={`tg-drawer-chevron${accountsExpanded ? ' open' : ''}`} />
          </button>
          {account.egress?.ip ? (
            <div className="tg-drawer-egress">
              {account.egress.checked_at ? <small className="muted">上次检测 · {dateLabel(account.egress.checked_at)}</small> : null}
              <ExitValue route={account.egress} />
            </div>
          ) : null}
        </div>

        {accountsExpanded ? (
          <div className="tg-drawer-accounts" role="region" aria-label="切换账号">
            {accounts.map((item) => {
              const current = item.id === account.id
              const liveStatus = current ? account.status : item.status
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`tg-drawer-account-item${current ? ' active' : ''}`}
                  onClick={() => {
                    if (!current) onSelectAccount(item.id)
                    onClose()
                  }}
                >
                  <ChatAvatar path={`/accounts/${item.id}`} name={item.name} fileId={item.photo_file_id} size="sm" />
                  <span className="tg-drawer-account-meta">
                    <strong>{item.name}</strong>
                    <small>{item.username ? `@${item.username}` : item.grouping || '未分组'}</small>
                  </span>
                  <span className="tg-drawer-account-badges">
                    {item.pinned ? <span className="tg-drawer-pin" title="常驻在线"><Radio size={13} /></span> : null}
                    <span className={`tg-drawer-dot dot-${liveStatus}`} title={liveStatus} />
                    {current ? <Check size={15} className="tg-drawer-check" /> : null}
                  </span>
                </button>
              )
            })}
          </div>
        ) : null}

        <div className="tg-drawer-body">
          <div className="tg-drawer-group">
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('all')}>
              <Wrench size={17} /><span>全部账号工具</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={onSavedMessages}>
              <Bookmark size={17} /><span>收藏夹</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => { onClose(); onStoryLibrary() }}>
              <Image size={17} /><span>我的故事</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => { onClose(); onStory() }}>
              <ImagePlus size={17} /><span>发布故事</span>
            </button>
          </div>

          <div className="tg-drawer-group">
            <div className="tg-drawer-section-label">新建与加入</div>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('new_group')}>
              <Users size={17} /><span>新建群组</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('new_channel')}>
              <Megaphone size={17} /><span>新建频道</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('new_direct')}>
              <MessageSquarePlus size={17} /><span>发起私聊</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('new_secret')}>
              <Lock size={17} /><span>发起秘密聊天</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('public_chat')}>
              <Compass size={17} /><span>查找公开对话</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('join_invite')}>
              <Link2 size={17} /><span>通过邀请链接加入</span>
            </button>
          </div>

          <div className="tg-drawer-group">
            <div className="tg-drawer-section-label">人脉与内容</div>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('contacts')}>
              <Contact size={17} /><span>联系人</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('vcard_import')}>
              <UserPlus size={17} /><span>导入已选联系人</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('folders')}>
              <FolderCog size={17} /><span>聊天文件夹管理</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => { onClose(); onMini() }}>
              <Globe2 size={17} /><span>打开小程序</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('purchase')}>
              <Sparkles size={17} /><span>购买与赠礼</span>
            </button>
          </div>

          <div className="tg-drawer-group">
            <div className="tg-drawer-section-label">资料与安全</div>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('profile')}>
              <UserCircle size={17} /><span>个人资料</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('devices')}>
              <Laptop size={17} /><span>登录设备</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('privacy')}>
              <Shield size={17} /><span>隐私与权限</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('password')}>
              <KeyRound size={17} /><span>两步验证</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('blocked')}>
              <Ban size={17} /><span>黑名单</span>
            </button>
            <button type="button" className="tg-drawer-item" onClick={() => openPanel('websites')}>
              <Globe size={17} /><span>已授权网站</span>
            </button>
          </div>

          <div className="tg-drawer-group">
            <div className="tg-drawer-section-label">管理面板</div>
            <button type="button" className="tg-drawer-item" onClick={() => { onClose(); onAccountSettings() }}>
              <Settings2 size={17} /><span>账号设置</span>
            </button>
            <button type="button" className="tg-drawer-item" disabled={changingDiagnostics} onClick={onToggleDiagnostics}>
              <Terminal size={17} /><span>{diagnosticsEnabled ? '关闭实时日志' : '开启实时日志'}</span>
              {diagnosticsEnabled ? <em className="tg-drawer-pill">开启</em> : null}
            </button>
          </div>
        </div>

        <div className="tg-drawer-foot">
          {confirmLogout ? (
            <div className="tg-drawer-logout-confirm">
              <p>确定退出当前 Telegram 会话？</p>
              <div>
                <button type="button" className="button danger compact" onClick={() => { setConfirmLogout(false); onClose(); onLogout() }}>
                  确认退出
                </button>
                <button type="button" className="button secondary compact" onClick={() => setConfirmLogout(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="tg-drawer-item danger" onClick={() => setConfirmLogout(true)}>
              <LogOut size={17} /><span>退出 Telegram 会话</span>
            </button>
          )}
        </div>
      </aside>
    </div>
  )
}
