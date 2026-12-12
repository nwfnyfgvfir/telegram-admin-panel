import { TwoStepVerification } from './TwoStepVerification'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, Ban, Check, ChevronRight, Compass, Contact, Folder, Gift, Globe, Globe2, Image, ImagePlus,
  KeyRound, Laptop, Link2, Lock, LogOut, Megaphone, MessageSquarePlus, Search, Shield, UserCircle, UserPlus, Users, X,
} from 'lucide-react'
import type { Account, Chat, InvoiceSource, Notify, WebPage } from './api'
import {
  ContactsPanel, FoldersPanel, PrivacySecurityPanel, ProfilePanel, type FolderItem,
} from './AccountManageModals'
import { MiniAppForm, StoryForm } from './ChatTools'
import { ContactImportPanel } from './ContactImport'
import { NewChannelPanel, NewGroupPanel, StartChatPanel } from './CreateChatModals'
import { LoginDevices } from './LoginDevices'
import { PurchaseWindow } from './PurchaseWindow'
import { StoryLibrary } from './StoryLibrary'
import { ChatAvatar, Dialog } from './ui'
import './AccountTools.css'

// Search also covers the individual operations that now live inside each page.
const pages = [
  { id: 'profile', label: '个人资料', icon: UserCircle, group: '我的账号', terms: '查看个人资料 修改姓名 名字 姓氏 修改用户名 修改简介 手机号码' },
  { id: 'contacts', label: '联系人', icon: Contact, group: '我的账号', terms: '查看联系人 添加联系人 删除联系人 通讯录' },
  { id: 'vcard_import', label: '导入联系人', icon: UserPlus, group: '我的账号', terms: '导入已选联系人 vCard 通讯录' },
  { id: 'folders', label: '聊天文件夹', icon: Folder, group: '我的账号', terms: '新建聊天文件夹 查看聊天文件夹 编辑聊天文件夹 移除聊天文件夹 删除文件夹' },
  { id: 'devices', label: '登录设备', icon: Laptop, group: '隐私与安全', terms: '查看登录设备 确认新登录设备 结束指定设备会话 结束其他设备会话 下线' },
  { id: 'privacy', label: '隐私与权限', icon: Shield, group: '隐私与安全', terms: '查看隐私权限 修改隐私权限 手机号码 最后上线时间 头像 转发 群组邀请 通话 生日 例外' },
  { id: 'password', label: '两步验证', icon: KeyRound, group: '隐私与安全', terms: '查看两步验证 开启两步验证 关闭两步验证 删除密码 添加密码 设置两步验证密码 添加恢复邮箱 移除恢复邮箱 删除恢复邮箱 查看恢复邮箱 更改恢复邮箱 验证恢复邮箱 重发恢复邮箱验证码 申请两步验证恢复验证码 核对恢复验证码 使用验证码恢复两步验证 找回密码' },
  { id: 'blocked', label: '黑名单', icon: Ban, group: '隐私与安全', terms: '查看黑名单 屏蔽用户 解除屏蔽' },
  { id: 'websites', label: '已授权网站', icon: Globe, group: '隐私与安全', terms: '查看已授权网站 解除网站授权' },
  { id: 'stories', label: '我的故事', icon: Image, group: '故事与服务', terms: '查看自己的故事互动 观看者 归档 相册' },
  { id: 'publish', label: '发布故事', icon: ImagePlus, group: '故事与服务', terms: '图片 视频 配乐' },
  { id: 'mini', label: '打开小程序', icon: Globe2, group: '故事与服务', terms: '机器人 链接' },
  { id: 'purchase', label: '购买与赠礼', icon: Gift, group: '故事与服务', terms: '查看 Premium 功能 查看 Premium 赠礼选项 查看 Stars 购买选项 查看礼物目录 查看 Stars 流水 余额' },
  { id: 'new_direct', label: '发起私聊', icon: MessageSquarePlus, group: '新建与加入', terms: '发消息' },
  { id: 'new_secret', label: '发起秘密聊天', icon: Lock, group: '新建与加入', terms: '加密私聊' },
  { id: 'new_group', label: '新建群组', icon: Users, group: '新建与加入', terms: '创建群组' },
  { id: 'new_channel', label: '新建频道或超级群组', icon: Megaphone, group: '新建与加入', terms: '创建频道或超级群组' },
  { id: 'public_chat', label: '查找公开对话', icon: Compass, group: '新建与加入', terms: '查找公开群组、频道或用户 搜索' },
  { id: 'join_invite', label: '通过邀请链接加入', icon: Link2, group: '新建与加入', terms: '查看邀请链接 预览邀请' },
  { id: 'logout', label: '退出 Telegram 会话', icon: LogOut, group: '会话', terms: '退出登录' },
] as const

export type AccountPage = typeof pages[number]['id'] | 'all'
const compact = (text: string) => text.replace(/\s/g, '').toLowerCase()

export function AccountTools({ path, account, initial, folders, chatId, onFoldersChanged, onClose, onChat,
  onWeb, onLink, onInvoice, onLogout, notify }: {
  path: string; account: Account; initial: AccountPage; folders: FolderItem[]; chatId: number | null
  onFoldersChanged: () => void; onClose: () => void; onChat: (chat: Chat) => void; onWeb: (page: WebPage) => void
  onLink: (link: string, write: boolean) => void; onInvoice: (source: InvoiceSource) => void; onLogout: () => void
  notify: Notify
}) {
  const [page, setPage] = useState(initial)
  const [notice, setNotice] = useState<{ text: string } | null>(null)
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 2500)
    return () => window.clearTimeout(timer)
  }, [notice])
  const [query, setQuery] = useState('')
  const menu = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const current = pages.find((item) => item.id === page) ?? pages[0]
  const visible = pages.filter(({ label, terms, group }) => compact([label, terms, group].join(' ')).includes(compact(query)))
  const close = <button type="button" className="icon-button" aria-label="关闭" onClick={onClose}><X size={20} /></button>

  useEffect(() => {
    if (page === 'all') return
    menu.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    if (!document.activeElement?.closest('.account-scroll')) heading.current?.focus()
  }, [page])

  const common = { path, notify: (text: string) => setNotice({ text }) }
  const chatProps = { path, notify, onClose }
  function content() {
    switch (current.id) {
      case 'profile': return <ProfilePanel {...common} accountName={account.name} />
      case 'contacts': return <ContactsPanel {...common} onClose={onClose} onOpenChat={onChat} onImportVCard={() => setPage('vcard_import')} />
      case 'vcard_import': return <ContactImportPanel {...common} />
      case 'folders': return <FoldersPanel {...common} folders={folders} onChanged={onFoldersChanged} />
      case 'devices': return <LoginDevices {...common} />
      case 'password': return <TwoStepVerification {...common} />
      case 'privacy': case 'blocked': case 'websites':
        return <PrivacySecurityPanel {...common} tab={current.id} />
      case 'new_group': return <NewGroupPanel {...chatProps} onCreated={onChat} />
      case 'new_channel': return <NewChannelPanel {...chatProps} onCreated={onChat} />
      case 'new_direct': case 'new_secret': case 'public_chat': case 'join_invite':
        return <StartChatPanel {...chatProps} mode={current.id} onOpenChat={onChat} />
      case 'stories': return <StoryLibrary path={path} />
      case 'publish': return <StoryForm path={path} onPosted={() => { common.notify('故事已提交发布'); setPage((value) => value === 'publish' ? 'stories' : value) }} />
      case 'mini': return <MiniAppForm path={path} chatId={chatId} onOpen={onWeb} onLink={onLink} />
      case 'purchase': return <PurchaseWindow path={path} onInvoice={onInvoice} />
      case 'logout': return <div className="account-logout">
        <LogOut size={36} />
        <h3>退出「{account.name}」的 Telegram 会话？</h3>
        <p>退出后，使用此账号需要在面板中重新登录。其他设备的会话会保留。</p>
        <div className="modal-actions">
          <button type="button" className="button secondary" onClick={() => setPage('all')}>取消</button>
          <button type="button" className="button danger" onClick={onLogout}>确认退出</button>
        </div>
      </div>
    }
  }
  return <Dialog title="Telegram 工具" className="account-tools" onClose={onClose}>
    <div className={`account-workspace${page === 'all' ? ' at-menu' : ''}`}>
      <aside className="account-menu">
        <header>
          <ChatAvatar path={`/accounts/${account.id}`} name={account.name} fileId={account.photo_file_id} size="sm" />
          <div><h2>Telegram 工具</h2><small>{account.name}</small></div>
          {close}
        </header>
        <div className="search-field">
          <Search size={16} />
          <input type="search" aria-label="搜索账号工具" placeholder="搜索工具" value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && visible.length === 1) setPage(visible[0].id)
            }} />
        </div>
        <nav ref={menu} aria-label="账号工具">
          {visible.map(({ id, icon: Icon, label, group }, index) => <div key={id}>
            {group !== visible[index - 1]?.group && id !== 'logout' ? <h3>{group}</h3> : null}
            <button type="button" aria-current={id === current.id ? 'page' : undefined}
              className={id === 'logout' ? 'account-signout' : ''} onClick={() => setPage(id)}>
              <Icon size={19} /><span>{label}</span><ChevronRight size={15} />
            </button>
          </div>)}
          {!visible.length ? <p role="status">没有找到相关工具</p> : null}
        </nav>
      </aside>
      <section className="account-detail" aria-label={current.label}>
        <header>
          <button type="button" className="icon-button" aria-label="返回账号工具" onClick={() => setPage('all')}><ArrowLeft size={21} /></button>
          <h2 ref={heading} tabIndex={-1}>{current.label}</h2>
          {close}
        </header>
        <div key={current.id} className="account-scroll">{content()}</div>
        {notice ? <div role="status" className="account-notice"><Check size={16} />{notice.text}</div> : null}
      </section>
    </div>
  </Dialog>
}
