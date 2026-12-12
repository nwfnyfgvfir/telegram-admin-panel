import { Fragment, useDeferredValue, useEffect, useRef, useState, type FormEvent } from 'react'
import { Activity, ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronsDownUp, ChevronsUpDown, CirclePlus, Copy, Download, Fingerprint, Folder, FolderOpen, Layers3, List, Plus, Radio, Search, Server, Settings2, Upload } from 'lucide-react'
import { AccountLoginBackup } from './AccountLoginBackup'
import { api, errorText, patch, post, type Account, type AccountDetail, type Egress, type Gateway, type Notify, type ProxyNode, type Workspace } from './api'
import { proxyBindings, ProxySelect } from './ProxyNodes'
import { ChatAvatar, dateLabel, Empty, Err, ExitValue, Modal, StatusPill, TriCheckbox } from './ui'

const PAGE_SIZE = 8
const VIEW_MODE_KEY = 'telegram-panel-accounts-view'
type AccountViewMode = 'grouped' | 'flat'
type AccountFormState = { name: string; grouping: string; proxy: string }

function savedViewMode(): AccountViewMode {
  try {
    const saved = localStorage.getItem(VIEW_MODE_KEY)
    if (saved === 'flat' || saved === 'grouped') return saved
  } catch { /* Ignore storage errors. */ }
  return 'grouped'
}

function saveViewMode(mode: AccountViewMode) {
  try { localStorage.setItem(VIEW_MODE_KEY, mode) }
  catch { /* Keep preference in memory. */ }
}

export function Accounts({ data, demo, onOpen, onDetails, onNew, onChange, notify }: {
  data: Workspace; onOpen: (account: Account) => void; onDetails: (account: Account) => void; onNew: () => void
  demo: boolean; onChange: () => void; notify: Notify
}) {
  const [raw, setRaw] = useState('')
  const [group, setGroup] = useState('')
  const [status, setStatus] = useState('')
  const [page, setPage] = useState(0)
  const [viewMode, setViewMode] = useState<AccountViewMode>(savedViewMode)
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const initializedGroups = useRef(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [bulk, setBulk] = useState(false)
  const [backupIds, setBackupIds] = useState<string[]>([])
  const [restoring, setRestoring] = useState(false)
  const query = useDeferredValue(raw).trim().toLowerCase()
  const groups = [...new Set(data.accounts.map((account) => account.grouping).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const gateways = new Map(data.gateways.map((gateway) => [gateway.id, gateway]))
  const nodes = new Map((data.proxy_nodes ?? []).map((node) => [node.id, node]))
  const filtered = data.accounts.filter((account) =>
    (!group || account.grouping === group) && (!status || account.status === status)
    && (!query || [account.name, account.username, account.grouping, account.telegram_name]
      .some((value) => value?.toLowerCase().includes(query))))
  const groupedAccounts = (() => {
    const named = new Map<string, Account[]>()
    const ungrouped: Account[] = []
    for (const account of filtered) {
      if (!account.grouping) ungrouped.push(account)
      else {
        const list = named.get(account.grouping)
        if (list) list.push(account)
        else named.set(account.grouping, [account])
      }
    }
    const entries = [...named.entries()]
      .sort(([left], [right]) => left.localeCompare(right, 'zh-CN'))
      .map(([key, accounts]) => ({ key, label: key, accounts }))
    if (ungrouped.length) entries.push({ key: '', label: '未分组', accounts: ungrouped })
    return entries
  })()
  const firstGroupKey = groupedAccounts[0]?.key
  useEffect(() => {
    if (!initializedGroups.current && firstGroupKey !== undefined) {
      initializedGroups.current = true
      setExpandedGroups(new Set([firstGroupKey]))
    }
  }, [firstGroupKey])
  const autoExpand = Boolean(query || group)
  const isGroupOpen = (key: string) => autoExpand || expandedGroups.has(key)
  const openGroupCount = groupedAccounts.filter((entry) => isGroupOpen(entry.key)).length
  const allGroupsOpen = groupedAccounts.length > 0 && openGroupCount === groupedAccounts.length
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const currentPage = Math.min(page, pageCount - 1)
  const start = currentPage * PAGE_SIZE
  const visible = filtered.slice(start, start + PAGE_SIZE)
  const selectedAccounts = data.accounts.filter((account) => selected.has(account.id))
  const selectedIds = selectedAccounts.map((account) => account.id)
  const selectedBackupIds = selectedAccounts.filter((account) => account.telegram_id).map((account) => account.id)
  const filteredBackupIds = filtered.filter((account) => account.telegram_id).map((account) => account.id)
  const backupFilterSelected = filteredBackupIds.length > 0 && filteredBackupIds.every((id) => selected.has(id))
  const scopeAccounts = viewMode === 'grouped' ? filtered : visible
  const showBackupSelection = filteredBackupIds.length > 0 &&
    (filteredBackupIds.length !== scopeAccounts.length || scopeAccounts.some((account) => !account.telegram_id))
  const scopeSelected = scopeAccounts.length > 0 && scopeAccounts.every((account) => selected.has(account.id))
  const scopePartial = !scopeSelected && scopeAccounts.some((account) => selected.has(account.id))
  function chooseViewMode(next: AccountViewMode) {
    setViewMode(next)
    saveViewMode(next)
  }
  function toggleGroupOpen(key: string) {
    initializedGroups.current = true
    setExpandedGroups((prior) => {
      const next = new Set(prior)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  function toggleAllGroups() {
    initializedGroups.current = true
    if (allGroupsOpen) setExpandedGroups(new Set())
    else setExpandedGroups(new Set(groupedAccounts.map((entry) => entry.key)))
  }
  function toggle(ids: string[], enabled: boolean) {
    setSelected((prior) => {
      const next = new Set(prior)
      for (const id of ids) {
        if (!enabled) next.delete(id)
        else next.add(id)
      }
      return next
    })
  }
  function renderAccountRow(account: Account, showGroupColumn: boolean) {
    const proxy = account.proxy_node_id ? nodes.get(account.proxy_node_id) : account.gateway_id ? gateways.get(account.gateway_id) : null
    return <tr key={account.id} className={selected.has(account.id) ? 'account-row-selected' : undefined}>
      <td><div className="selectable-profile"><input aria-label={`选择${account.name}`} type="checkbox" checked={selected.has(account.id)}
        onChange={(event) => toggle([account.id], event.target.checked)} /><button className="profile-cell" onClick={() => onDetails(account)}>
        <ChatAvatar path={`/accounts/${account.id}`} name={account.name} fileId={account.photo_file_id} size="sm" /><span><strong>{account.name}</strong><small>{account.username ? `@${account.username}` : account.telegram_name || (account.telegram_id ? '已授权' : '尚未授权')}</small></span>
      </button></div></td>
      {showGroupColumn ? <td data-empty={!account.grouping}>{account.grouping ? <span className="group-tag">{account.grouping}</span> : <span className="muted">—</span>}</td> : null}
      <td className="account-status-cell"><StatusPill status={account.status} />{account.pinned ? <span className="resident" title="常驻"><Radio size={13} /></span> : null}</td>
      <td>{proxy ? <span className="gateway-cell"><Server size={15} />{proxy.name}</span> : <span className="muted">未绑定</span>}</td>
      <td data-empty={!account.egress?.ip}><ExitValue route={account.egress} /></td>
      <td className="account-actions-cell"><div className="row-actions">
        <button className="icon-button" title="账号设置" aria-label={`${account.name}的账号设置`} onClick={() => onDetails(account)}><Settings2 size={17} /></button>
        <button className="row-open" onClick={() => onOpen(account)}>打开<ArrowUpRight size={15} /></button>
      </div></td>
    </tr>
  }
  const online = data.accounts.filter((account) => account.status === 'online').length
  const pinned = data.accounts.filter((account) => account.pinned).length
  return <>
    <section className="page-title">
      <div>
        <h1>账号管理</h1><p>查看会话状态、常驻设置和代理出口。</p>
        {data.pending_account_cleanups > 0 ? <p role="status">有 {data.pending_account_cleanups} 个已移除账号的服务器数据待清理。</p> : null}
      </div>
      <div className="account-title-actions">
        {!demo ? <button className="button secondary" onClick={() => setRestoring(true)}><Upload size={17} />还原登录凭据</button> : null}
        <button className="button primary" onClick={onNew}><Plus size={18} />添加账号</button>
      </div>
    </section>
    {restoring ? <AccountLoginBackup onClose={() => setRestoring(false)} onComplete={(account) => {
      setRestoring(false)
      onChange()
      if (account) onDetails(account)
      notify('登录凭据已还原，请绑定代理出口后连接')
    }} /> : null}
    {backupIds.length ? <AccountLoginBackup accountIds={backupIds} onClose={() => setBackupIds([])} onComplete={() => {
      setBackupIds([])
      onChange()
      notify('批量备份已开始下载，文件内附备份结果')
    }} /> : null}
    <div className="metrics">
      <Metric icon={<Layers3 size={20} />} name="账号总数" value={data.accounts.length} note={`容量 ${data.limits.accounts.toLocaleString('zh-CN')} 个`} />
      <Metric icon={<Activity size={20} />} name="在线会话" value={online} note={data.queue ? `${data.queue} 个排队中` : `${pinned} 个设为常驻`} tone="green" />
      <Metric icon={<Server size={20} />} name="代理出口" value={gateways.size + nodes.size}
        note={`${data.accounts.filter((account) => account.gateway_id || account.proxy_node_id).length} 个账号已绑定`} tone="amber" />
    </div>
    <section className="panel account-panel">
      <div className="panel-bar">
        <div className="panel-label">
          <h2>账号列表</h2><span>{filtered.length}</span>
          <div className="view-switch" role="group" aria-label="账号列表视图">
            <button type="button" className={viewMode === 'grouped' ? 'active' : undefined} aria-pressed={viewMode === 'grouped'}
              onClick={() => chooseViewMode('grouped')}><FolderOpen size={14} />按分组</button>
            <button type="button" className={viewMode === 'flat' ? 'active' : undefined} aria-pressed={viewMode === 'flat'}
              onClick={() => chooseViewMode('flat')}><List size={14} />平铺列表</button>
          </div>
        </div>
        <div className="filters">
          {selectedIds.length ? <button className="button secondary compact" disabled={selectedIds.length > 100 || (!gateways.size && !nodes.size)}
            title={selectedIds.length > 100 ? '每次最多绑定 100 个账号' : undefined} onClick={() => setBulk(true)}>绑定出口 · {selectedIds.length}</button> : null}
          {viewMode === 'grouped' && groupedAccounts.length > 0 && !autoExpand ? <button type="button" className="button secondary compact"
            onClick={toggleAllGroups}>
            {allGroupsOpen ? <><ChevronsDownUp size={15} />全部折叠</> : <><ChevronsUpDown size={15} />全部展开</>}
          </button> : null}
          <label className="search-field"><Search size={16} /><input aria-label="搜索账号" placeholder="搜索名称或用户名" value={raw} onChange={(e) => { setRaw(e.target.value); setPage(0) }} /></label>
          <select aria-label="筛选账号分组" value={group} onChange={(e) => { setGroup(e.target.value); setPage(0) }}><option value="">全部分组</option>{groups.map((item) => <option key={item}>{item}</option>)}</select>
          <select aria-label="筛选账号状态" value={status} onChange={(e) => { setStatus(e.target.value); setPage(0) }}>
            <option value="">全部状态</option><option value="online">在线</option><option value="offline">离线</option>
            <option value="authorization">待登录</option><option value="connecting">连接中</option><option value="queued">排队中</option><option value="blocked">出口阻断</option>
            <option value="worker_error">会话服务异常</option>
          </select>
        </div>
      </div>
      {!demo && (showBackupSelection || selectedBackupIds.length > 0) ? <div className="account-batch-actions">
        {showBackupSelection ? <label className="backup-selection">
          <TriCheckbox aria-label="选择全部筛选结果中的可备份账号" checked={backupFilterSelected}
            indeterminate={!backupFilterSelected && filteredBackupIds.some((id) => selected.has(id))}
            onChange={(event) => toggle(filteredBackupIds, event.target.checked)} />
          可备份账号{filtered.length > scopeAccounts.length ? '（跨页）' : ''} · {filteredBackupIds.length}
        </label> : null}
        {selectedBackupIds.length ? <button className="button secondary compact" type="button" onClick={() => setBackupIds(selectedBackupIds)}>
          <Download size={15} />批量备份 · {selectedBackupIds.length}
        </button> : null}
      </div> : null}
      {filtered.length ? <div className="table-scroll">
        <table className={viewMode === 'grouped' ? 'accounts-grouped' : undefined}>
          <thead><tr>
            <th><span><TriCheckbox aria-label={viewMode === 'grouped' ? '选择全部筛选账号' : '选择当前页账号'} checked={scopeSelected} indeterminate={scopePartial}
              onChange={(event) => toggle(scopeAccounts.map((account) => account.id), event.target.checked)} />账号</span></th>
            {viewMode === 'flat' ? <th>分组</th> : null}
            <th>会话</th><th>代理出口</th><th>出口 IP</th><th className="right">操作</th>
          </tr></thead>
          <tbody>
            {viewMode === 'flat' ? visible.map((account) => renderAccountRow(account, true)) : groupedAccounts.map((entry) => {
              const open = isGroupOpen(entry.key)
              const ids = entry.accounts.map((account) => account.id)
              const selectedInGroup = entry.accounts.filter((account) => selected.has(account.id)).length
              const groupAllSelected = selectedInGroup === entry.accounts.length
              const groupPartial = selectedInGroup > 0 && !groupAllSelected
              const onlineCount = entry.accounts.filter((account) => account.status === 'online').length
              const issueCount = entry.accounts.filter((account) => account.status === 'blocked' || account.status === 'worker_error').length
              const pendingAccounts = entry.accounts.filter((account) => account.status === 'authorization' || account.status === 'connecting' || account.status === 'queued')
              const pendingLabel = pendingAccounts.length && pendingAccounts.every((account) => account.status === 'authorization') ? '待登录' : '待处理'
              return <Fragment key={entry.key || '__ungrouped__'}>
                <tr className={`account-group-row${open ? ' open' : ''}`}>
                  <td colSpan={5}>
                    <div className="account-group-header">
                      <TriCheckbox aria-label={`选择分组${entry.label}的全部账号`} checked={groupAllSelected} indeterminate={groupPartial}
                        onClick={(event) => event.stopPropagation()}
                        onChange={(event) => toggle(ids, event.target.checked)} />
                      <button type="button" className="account-group-toggle" aria-expanded={open}
                        onClick={() => toggleGroupOpen(entry.key)}>
                        <ChevronRight size={15} className={`account-group-chevron${open ? ' open' : ''}`} />
                        {open ? <FolderOpen size={15} className="account-group-icon" /> : <Folder size={15} className="account-group-icon" />}
                        <strong className="account-group-name">{entry.label}</strong>
                        <span className="account-group-count">{entry.accounts.length} 个账号</span>
                        {selectedInGroup > 0 ? <span className="account-group-selected">已选 {selectedInGroup}</span> : null}
                        <span className="account-group-summary">
                          {onlineCount > 0 ? <span className="pill status-online"><i />{onlineCount} 在线</span> : null}
                          {pendingAccounts.length > 0 ? <span className="pill status-authorization"><i />{pendingAccounts.length} {pendingLabel}</span> : null}
                          {issueCount > 0 ? <span className="pill status-blocked"><i />{issueCount} 异常</span> : null}
                          {!onlineCount && !pendingAccounts.length && !issueCount ? <span className="pill">全部离线</span> : null}
                        </span>
                      </button>
                    </div>
                  </td>
                </tr>
                {open ? entry.accounts.map((account) => renderAccountRow(account, false)) : null}
              </Fragment>
            })}
          </tbody>
        </table>
      </div> : <Empty title={data.accounts.length ? '没有匹配的账号' : '还没有 Telegram 账号'}>
        {data.accounts.length ? <p>调整分组、状态或搜索条件。</p> : <button className="button secondary" onClick={onNew}><CirclePlus size={16} />添加账号</button>}
      </Empty>}
      <div className="table-footer">
        {viewMode === 'grouped' ? <>
          <span>{filtered.length ? `共 ${groupedAccounts.length} 个分组 · ${filtered.length} 个账号` : '0 个账号'}</span>
          <span>{groupedAccounts.length ? `已展开 ${openGroupCount} / ${groupedAccounts.length} 组${autoExpand ? '（筛选时自动展开）' : ''}` : ''}</span>
        </> : <>
          <span>{filtered.length ? `显示 ${start + 1}–${start + visible.length} / ${filtered.length}` : '0 个账号'}</span>
          <div className="pagination"><button className="icon-button" aria-label="上一页" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={17} /></button>
            <span>{currentPage + 1} / {pageCount}</span><button className="icon-button" aria-label="下一页" disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)}><ChevronRight size={17} /></button>
          </div>
        </>}
      </div>
    </section>
    {bulk ? <BulkEditor ids={selectedIds} gateways={data.gateways} nodes={data.proxy_nodes ?? []} onClose={() => setBulk(false)} onSaved={(updated, unavailable) => {
      setBulk(false)
      setSelected(new Set(unavailable))
      onChange()
      notify(unavailable.length ? `已绑定 ${updated.length} 个，${unavailable.length} 个待处理` : `已绑定 ${updated.length} 个账号`, unavailable.length ? 'error' : 'info')
    }} /> : null}
  </>
}

function BulkEditor({ ids, gateways, nodes, onClose, onSaved }: {
  ids: string[]; gateways: Gateway[]; nodes: ProxyNode[]; onClose: () => void; onSaved: (updated: string[], unavailable: string[]) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    try {
      const result = await api<{ updated: string[]; unavailable: string[] }>('/bindings', {
        method: 'PUT', body: JSON.stringify({ account_ids: ids, ...proxyBindings(String(form.get('proxy') ?? '')) }),
      })
      onSaved(result.updated, result.unavailable)
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="批量绑定出口" description={`已选择 ${ids.length} 个账号，变更出口时会先关闭这些账号的旧连接。`} onClose={onClose}>
    <form className="form" onSubmit={submit}><ProxySelect gateways={gateways} nodes={nodes} required disabled={busy} />
      <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy || !ids.length}>确认绑定</button></div>
    </form>
  </Modal>
}

function Metric({ icon, name, value, note, tone = '' }: { icon: React.ReactNode; name: string; value: number; note: string; tone?: string }) {
  return <section className="metric"><div className={`metric-icon ${tone}`}>{icon}</div>
    <div><div className="metric-name">{name}</div><strong>{value.toLocaleString('zh-CN')}</strong><div className="metric-note">{note}</div></div>
  </section>
}

const deviceSources = { tdlib: '当前 TDLib 会话', persisted: '已持久化账号指纹', demo: '演示会话（已持久化指纹）' }

function AccountIdentity({ account }: { account: Account }) {
  const [copyStatus, setCopyStatus] = useState<{ label: string; ok: boolean }>()
  useEffect(() => {
    if (!copyStatus) return
    const timer = window.setTimeout(() => setCopyStatus(undefined), 2000)
    return () => window.clearTimeout(timer)
  }, [copyStatus])
  const [detail, setDetail] = useState<AccountDetail | null>(null)
  const [error, setError] = useState('')
  const { id, status, telegram_id: recordedUser } = account
  useEffect(() => {
    const controller = new AbortController()
    void api<AccountDetail>(`/accounts/${id}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return
        setDetail(result)
        setError('')
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return
        setDetail(null)
        setError(errorText(failure))
      })
    return () => controller.abort()
  }, [id, status, recordedUser])

  const device = detail?.device
  const telegramId = detail ? detail.telegram_id : recordedUser
  const identity = detail ?? account
  function identifier(label: string, value: string) {
    return <div><dt>{label}</dt><dd>
      <code>{value}</code>
      <button type="button" className="icon-button" aria-label={`复制${label}`} title={`复制${label}`} onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          setCopyStatus({ label, ok: true })
        } catch { setCopyStatus({ label, ok: false }) }
      }}>{copyStatus?.label === label && copyStatus.ok ? <Check size={16} /> : <Copy size={14} />}</button>
    </dd></div>
  }
  return <section className="account-identity" aria-label="账号详情">
    <div className="identity-heading"><h3>账号详情</h3>
      {device ? <small>{deviceSources[device.source]}</small> : null}
    </div>
    <dl className="account-facts">
      <div><dt>Telegram 昵称</dt><dd>{identity.telegram_name || (telegramId ? account.name : '待授权')}</dd></div>
      {identity.username ? <div><dt>Telegram 用户名</dt><dd>@{identity.username.replace(/^@/, '')}</dd></div> : null}
      {device ? <>
        <div><dt>设备型号</dt><dd>{device.device_model || '未提供'}</dd></div>
        <div><dt>系统版本</dt><dd>{device.system_version || '未提供'}</dd></div>
        <div><dt>应用版本</dt><dd>{device.application_version}</dd></div>
        <div><dt>系统语言</dt><dd>{device.system_language_code}</dd></div>
        <div><dt>浏览器语言</dt><dd>{device.browser_locale}</dd></div>
        <div className="account-wide"><dt>浏览器 User-Agent</dt><dd><code>{device.user_agent}</code></dd></div>
      </> : null}
    </dl>
    <details className="account-identifiers">
      <summary><Fingerprint size={16} />查看技术标识<ChevronDown size={15} /></summary>
      <span role="status" className={copyStatus?.ok ? 'sr-only' : 'negative'}>
        {copyStatus ? copyStatus.ok ? `已复制${copyStatus.label}` : '请手动选择并复制标识' : ''}
      </span>
      <dl>
        {identifier('账号 UUID', id)}
        {telegramId ? identifier('Telegram 用户 ID', telegramId) : null}
      </dl>
    </details>
    <Err message={error} />
    {!device && !error ? <p role="status">{detail
      ? '暂时无法读取账号设备指纹' : '正在读取设备指纹…'}</p> : null}
  </section>
}

export function AccountEditor({ account, demo, gateways, nodes, onClose, onSaved, notify }: {
  account?: Account; demo: boolean; gateways: Gateway[]; nodes: ProxyNode[]; onClose: () => void; onSaved: () => void; notify: Notify
}) {
  const [form, setForm] = useState<AccountFormState>({
    name: account?.name ?? '', grouping: account?.grouping ?? '',
    proxy: account?.proxy_node_id ? `node:${account.proxy_node_id}` : account?.gateway_id ? `resin:${account.gateway_id}` : '',
  })
  const [pinned, setPinned] = useState(account?.pinned ?? false)
  const [route, setRoute] = useState(account?.egress ?? null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  function field(name: keyof AccountFormState, value: string) { setForm((old) => ({ ...old, [name]: value })) }
  async function save(event: FormEvent) {
    event.preventDefault()
    setBusy('save')
    setError('')
    try {
      const payload = { name: form.name, grouping: form.grouping, ...proxyBindings(form.proxy) }
      if (account) await patch(`/accounts/${account.id}`, { ...payload, pinned })
      else await post('/accounts', payload)
      onSaved()
      onClose()
      notify(account ? '账号设置已保存' : '账号已添加')
    } catch (error) { setError(errorText(error)) }
    finally { setBusy('') }
  }
  async function check() {
    if (!account) return
    setBusy('route')
    setError('')
    try {
      setRoute(await post<Egress>(`/accounts/${account.id}/route`))
      onSaved()
    }
    catch (error) { setError(errorText(error)) }
    finally { setBusy('') }
  }
  async function remove() {
    if (!account) return
    setBusy('delete')
    setError('')
    try {
      const result = await api<{ deleted: boolean; cleanup_pending: boolean }>(`/accounts/${account.id}`, { method: 'DELETE' })
      onSaved()
      onClose()
      notify(result.cleanup_pending ? '账号已移除，授权库和网页数据将在后台清理' : '账号已移除')
    } catch (error) { setError(errorText(error)) }
    finally { setBusy('') }
  }
  if (account && backingUp) return <AccountLoginBackup account={account} onClose={() => setBackingUp(false)} onComplete={() => {
    setBackingUp(false)
    onSaved()
    notify('已开始下载加密登录备份')
  }} />
  return <Modal title={account ? '账号设置' : '添加 Telegram 账号'} description={account?.name} onClose={onClose}>
    {account ? <AccountIdentity account={account} /> : null}
    <form className="form" onSubmit={save}>
      <label>账号名称<input autoFocus required maxLength={90} placeholder="例如 产品协作" value={form.name} onChange={(e) => field('name', e.target.value)} /></label>
      <label>分组<input maxLength={90} placeholder="可选" value={form.grouping} onChange={(e) => field('grouping', e.target.value)} /></label>
      <ProxySelect gateways={gateways} nodes={nodes} value={form.proxy} onChange={(value) => field('proxy', value)} disabled={!!busy} />
      {account ? <>
        <label className="check-line"><input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />常驻接收消息</label>
        <div className="route-readout"><span><ExitValue route={route} />
          <small>{route?.checked_at ? `上次检测 ${dateLabel(route.checked_at)}` : '尚未检测出口'}</small>
          <small role="status" title="首次检测建立基准，后续检测到不同 IP 时累计一次">已检测到 {route?.ip_changes ?? 0} 次 IP 变化</small>
        </span>
          <button className="button secondary compact" type="button" disabled={!!busy || !(account.gateway_id || account.proxy_node_id)} onClick={() => void check()}>{busy === 'route' ? '核对中…' : '检测当前出口'}</button>
        </div>
        {!demo && account.telegram_id ? <button type="button" className="button secondary" disabled={!!busy}
          onClick={() => setBackingUp(true)}><Download size={16} />备份登录凭据</button> : null}
      </> : null}
      <Err message={error} />
      {confirmDelete ? <div className="confirm-box"><p>账号会从面板移除，服务器上的授权库和网页数据将在后台清理。</p>
        <button type="button" className="button danger" disabled={!!busy} onClick={() => void remove()}>确认移除</button>
        <button type="button" className="button secondary" onClick={() => setConfirmDelete(false)}>保留账号</button>
      </div> : null}
      <div className="modal-actions">
        {account && !confirmDelete ? <button type="button" className="button text-danger push-left" disabled={!!busy} onClick={() => setConfirmDelete(true)}>移除账号</button> : null}
        <button type="button" className="button secondary" onClick={onClose}>取消</button>
        <button className="button primary" disabled={!!busy}><Check size={16} />{busy === 'save' ? '保存中…' : account ? '保存设置' : '添加账号'}</button>
      </div>
    </form>
  </Modal>
}
