import { useDeferredValue, useEffect, useRef, useState, type FormEvent } from 'react'
import { Pencil, Plus, Search, Trash2, Zap } from 'lucide-react'
import { api, errorText, post, type Gateway, type Notify, type ProxyCheck, type ProxyNode, type Workspace } from './api'
import { dateLabel, Empty, Err, ExitValue, Modal, TriCheckbox } from './ui'

const PROTOCOL_LABELS: Record<string, string> = {
  vmess: 'VMess', vless: 'VLESS', 'vless-xhttp': 'VLESS + XHTTP', shadowsocks: 'Shadowsocks', trojan: 'Trojan', socks: 'SOCKS5',
  http: 'HTTP(S)', hysteria: 'Hysteria', hysteria2: 'Hysteria 2', tuic: 'TUIC', anytls: 'AnyTLS',
  ssh: 'SSH', naive: 'NaiveProxy', wireguard: 'WireGuard', snell: 'Snell', masque: 'MASQUE',
}

function protocolLabel(protocol: string) {
  const label = protocol.replace(/^xray-/, '')
  return PROTOCOL_LABELS[label] || label
}

export function proxyBindings(value: string) {
  const [kind, id] = value.split(':', 2)
  return { gateway_id: kind === 'resin' ? id : null, proxy_node_id: kind === 'node' ? id : null }
}

export function ProxySelect({ gateways, nodes, value, onChange, required, disabled }: {
  gateways: Gateway[]; nodes: ProxyNode[]; value?: string; onChange?: (value: string) => void
  required?: boolean; disabled?: boolean
}) {
  return <label>代理出口<select name="proxy" value={value} onChange={onChange ? (event) => onChange(event.target.value) : undefined}
    disabled={disabled} required={required}>
    <option value="">{required ? '请选择出口' : '稍后绑定'}</option>
    {nodes.length ? <optgroup label="代理节点池">{nodes.map((node) =>
      <option key={node.id} value={`node:${node.id}`}>{node.name} · {protocolLabel(node.protocol)}</option>)}</optgroup> : null}
    {gateways.length ? <optgroup label="Resin 网关">{gateways.map((gateway) =>
      <option key={gateway.id} value={`resin:${gateway.id}`}>{gateway.name} · {gateway.platform}</option>)}</optgroup> : null}
  </select></label>
}

type ImportResult = { items: ProxyNode[]; duplicates: number; errors: { line: number; message: string }[] }
type Removal = { ids: string[]; name?: string; retained: number }
type RemovalResult = { deleted: string[]; bound: string[]; missing: string[] }
const CHECK_CONCURRENCY = 5

export function ProxyNodes({ data, onChange, notify }: { data: Workspace; onChange: () => void; notify: Notify }) {
  const [search, setSearch] = useState('')
  const [importing, setImporting] = useState(false)
  const [editing, setEditing] = useState<ProxyNode | null>(null)
  const [removing, setRemoving] = useState<Removal | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [checks, setChecks] = useState<Record<string, ProxyCheck>>({})
  const [selected, setSelected] = useState(() => new Set<string>())
  const [testing, setTesting] = useState(() => new Set<string>())
  const [batchTotal, setBatchTotal] = useState(0)
  const checkRun = useRef<AbortController | null>(null)
  useEffect(() => () => checkRun.current?.abort(), [])
  const query = useDeferredValue(search).trim().toLowerCase()
  const nodes = data.proxy_nodes ?? []
  const filtered = nodes.filter((node) => [node.name, node.host, node.protocol].some((value) => value.toLowerCase().includes(query)))
  const selectedIds = filtered.filter((node) => selected.has(node.id)).map((node) => node.id)
  const allSelected = filtered.length > 0 && selectedIds.length === filtered.length
  const assigned = new Map<string, number>()
  data.accounts.forEach(({ proxy_node_id }) => {
    if (proxy_node_id) assigned.set(proxy_node_id, (assigned.get(proxy_node_id) ?? 0) + 1)
  })
  const removableIds = selectedIds.filter((id) => !assigned.has(id))

  function toggleSelection(id: string, checked: boolean) {
    setSelected((prior) => {
      const next = new Set(prior)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  async function checkNodes(ids: string[]) {
    if (!ids.length || checkRun.current) return
    const controller = new AbortController()
    checkRun.current = controller
    setTesting(new Set(ids))
    setBatchTotal(ids.length > 1 ? ids.length : 0)
    const queue = [...ids]
    let failures = 0
    async function nextCheck() {
      let id: string | undefined
      while (!controller.signal.aborted && (id = queue.shift()) !== undefined) {
        const nodeId = id
        let result: ProxyCheck
        try {
          result = await api<ProxyCheck>(`/proxy-nodes/${nodeId}/check`, { method: 'POST', signal: controller.signal })
          if (result.status === 'blocked') failures++
        } catch (error) {
          if (controller.signal.aborted) return
          failures++
          const reason = errorText(error)
          result = { status: 'error', ip: null, checked_at: null, latency_ms: null, reason }
          if (ids.length === 1) notify(reason, 'error')
        }
        if (controller.signal.aborted) return
        setChecks((prior) => ({ ...prior, [nodeId]: result }))
        setTesting((prior) => {
          const next = new Set(prior)
          next.delete(nodeId)
          return next
        })
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(ids.length, CHECK_CONCURRENCY) }, nextCheck))
      if (!controller.signal.aborted && ids.length > 1) {
        notify(failures ? `已检测 ${ids.length} 个节点，${failures} 个失败` : `已完成 ${ids.length} 个节点的检测`,
          failures ? 'error' : 'info')
      }
    }
    finally {
      checkRun.current = null
      if (!controller.signal.aborted) {
        setTesting(new Set())
        setBatchTotal(0)
      }
    }
  }

  function confirmRemoval(removal: Removal) {
    setDeleteError('')
    setRemoving(removal)
  }

  async function remove() {
    if (!removing || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      const { ids, name, retained } = removing
      let result: RemovalResult
      if (name !== undefined) {
        await api(`/proxy-nodes/${ids[0]}`, { method: 'DELETE' })
        result = { deleted: ids, bound: [], missing: [] }
      } else {
        result = await api<RemovalResult>('/proxy-nodes', { method: 'DELETE', body: JSON.stringify({ node_ids: ids }) })
      }
      const gone = new Set([...result.deleted, ...result.missing])
      setSelected((prior) => new Set([...prior].filter((id) => !gone.has(id))))
      setChecks((prior) => Object.fromEntries(Object.entries(prior).filter(([id]) => !gone.has(id))))
      setRemoving(null)
      const kept = result.bound.length + retained
      const parts = [`已移除 ${result.deleted.length} 个节点`]
      if (kept) parts.push(`${kept} 个已绑定节点已保留`)
      if (result.missing.length) parts.push(`${result.missing.length} 个节点已不存在`)
      notify(name === undefined ? parts.join('，') : '节点已移除')
      onChange()
    } catch (error) { setDeleteError(errorText(error)) }
    finally { setDeleting(false) }
  }
  return <>
    <section className="page-title"><div><h1>代理节点池</h1><p>导入代理节点，检测出口后按名称绑定账号。</p></div>
      <button className="button primary" onClick={() => setImporting(true)}><Plus size={18} />导入节点</button>
    </section>
    <section className="panel node-panel">
      {nodes.length ? <div className="panel-bar">
        <div className="panel-label"><h2>节点</h2><span>{filtered.length}</span></div>
        <label className="search-field"><Search size={16} /><input aria-label="搜索节点" placeholder="节点名称、地址或协议"
          value={search} onChange={(event) => { setSearch(event.target.value); setSelected(new Set()) }} /></label>
      </div> : null}
      {selectedIds.length || batchTotal ? <div className="node-batch-actions">
        {selectedIds.length ? <>
          <small className="muted">已选 {selectedIds.length} 个</small>
          <button className="button secondary compact" disabled={testing.size > 0} onClick={() => void checkNodes(selectedIds)}>
            <Zap size={15} />批量检测
          </button>
          <button className="button text-danger compact" disabled={testing.size > 0 || !removableIds.length}
            title={!removableIds.length ? '所选节点均已绑定账号' : undefined}
            onClick={() => confirmRemoval({ ids: removableIds, retained: selectedIds.length - removableIds.length })}>
            <Trash2 size={15} />批量删除
          </button>
        </> : null}
        {batchTotal ? <small className="muted" role="status">已检测 {batchTotal - testing.size} / {batchTotal}</small> : null}
      </div> : null}
      {filtered.length ? <div className="table-scroll"><table className="node-table">
        <thead><tr><th><span><TriCheckbox aria-label="选择全部筛选节点" checked={allSelected}
          indeterminate={!allSelected && selectedIds.length > 0}
          onChange={(event) => setSelected(new Set(event.target.checked ? filtered.map((node) => node.id) : []))} />节点</span></th><th>协议</th><th>出口 IP</th><th>延迟</th><th>账号绑定</th><th className="right">操作</th></tr></thead>
        <tbody>{filtered.map((node) => {
          const checkResult = checks[node.id] ?? node.check
          const pending = testing.has(node.id)
          const count = assigned.get(node.id) ?? 0
          return <tr key={node.id}>
            <td><div className="node-title"><input className="node-select" type="checkbox" aria-label={`选择${node.name}`}
              checked={selected.has(node.id)} onChange={(event) => toggleSelection(node.id, event.target.checked)} />
              <span><strong>{node.name}</strong>
              <small>{node.host}:{node.port}</small></span></div></td>
            <td>{protocolLabel(node.protocol)}</td>
            <td><div className="node-status">{checkResult?.ip ? <ExitValue route={checkResult} /> : null}
              <small className={checkResult?.status === 'blocked' || checkResult?.status === 'error' ? 'negative' : 'muted'} role={pending && !batchTotal ? 'status' : undefined}>
                {pending ? '检测中…' : checkResult?.reason || (checkResult?.checked_at ? dateLabel(checkResult.checked_at) : '尚未检测')}
              </small></div></td>
            <td><span className="node-mobile-label">延迟 </span>{checkResult?.latency_ms != null ? <code>{checkResult.latency_ms} ms</code> : '—'}</td>
            <td><span className="node-mobile-label">绑定 </span>{count}<span className="node-mobile-label"> 个账号</span></td>
            <td><div className="row-actions">
              <button className="button secondary compact" disabled={testing.size > 0} aria-label={`检测${node.name}`} onClick={() => void checkNodes([node.id])}>
                <Zap size={15} />检测出口
              </button>
              <button className="icon-button" disabled={pending} aria-label={`编辑${node.name}`} title="编辑" onClick={() => setEditing(node)}><Pencil size={16} /></button>
              <button className="icon-button" disabled={pending || count > 0} aria-label={`移除${node.name}`}
                title={count ? '请先更换已绑定账号的出口' : '移除节点'} onClick={() => confirmRemoval({ ids: [node.id], name: node.name, retained: 0 })}><Trash2 size={16} /></button>
            </div></td>
          </tr>
        })}</tbody>
      </table></div> : <Empty title={nodes.length ? '没有匹配的节点' : '节点池为空'}>
        {!nodes.length ? <button className="button secondary" onClick={() => setImporting(true)}><Plus size={16} />导入节点</button> : null}
      </Empty>}
    </section>
    {importing ? <ImportNodes onClose={() => setImporting(false)} onSaved={onChange} /> : null}
    {editing ? <EditNode node={editing} onClose={() => setEditing(null)} onSaved={(unavailable) => {
      const id = editing.id
      setChecks((old) => { const next = { ...old }; delete next[id]; return next })
      setEditing(null)
      onChange()
      notify(unavailable.length ? `节点已保存，${unavailable.length} 个账号需重新连接` : '节点已保存', unavailable.length ? 'error' : 'info')
    }} /> : null}
    {removing ? <Modal title={removing.name === undefined ? '批量删除节点' : '移除节点'}
      description={removing.name ?? `移除 ${removing.ids.length} 个节点。${removing.retained ? `${removing.retained} 个已绑定账号的节点将保留。` : ''}`}
      onClose={() => { if (!deleting) setRemoving(null) }}>
      <Err message={deleteError} /><div className="modal-actions">
        <button className="button secondary" disabled={deleting} onClick={() => setRemoving(null)}>取消</button>
        <button className="button danger" disabled={deleting} onClick={() => void remove()}>{removing.name === undefined ? '确认删除' : '移除节点'}</button>
      </div>
    </Modal> : null}
  </>
}

function ImportNodes({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<ImportResult | null>(null)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || result?.items.length) return
    setBusy(true)
    setError('')
    try {
      const imported = await post<ImportResult>('/proxy-nodes/import', { content })
      setResult(imported)
      if (imported.items.length) { setContent(''); onSaved() }
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="导入代理节点" description="可粘贴分享链接、Base64 订阅正文、Xray JSON/YAML/TOML 或 sing-box JSON。" onClose={() => { if (!busy) onClose() }} wide>
    <form className="form" onSubmit={submit}>
      {result ? <p role="status">已导入 {result.items.length} 个节点{result.duplicates ? `，跳过 ${result.duplicates} 个重复节点` : ''}</p> : null}
      {!result?.items.length ? <label>节点内容
        <textarea autoFocus required rows={8} maxLength={196608} spellCheck={false} autoComplete="off"
          placeholder="每行一条分享链接，例如 vmess://、vless://、ss://、trojan://、hysteria2://"
          value={content} disabled={busy} onChange={(event) => { setContent(event.target.value); setResult(null) }} /></label> : null}
      {result?.errors.length ? <ul className="node-import-errors">{result.errors.map(({ line, message }) =>
        <li key={line}>第 {line} 项 · {message}</li>)}</ul> : null}
      <Err message={error} />
      <div className="modal-actions"><button className="button secondary" type="button" disabled={busy} onClick={onClose}>{result?.items.length ? '完成' : '取消'}</button>
        {!result?.items.length ? <button className="button primary" disabled={busy}>{busy ? '正在导入…' : '导入节点'}</button> : null}</div>
    </form>
  </Modal>
}

function EditNode({ node, onClose, onSaved }: { node: ProxyNode; onClose: () => void; onSaved: (unavailable: string[]) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      const result = await api<{ unavailable: string[] }>(`/proxy-nodes/${node.id}`, {
        method: 'PUT', body: JSON.stringify({ name: fields.get('name'), host: fields.get('host'), port: Number(fields.get('port')),
          replacement: fields.get('replacement') }),
      })
      onSaved(result.unavailable)
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="编辑代理节点" description={protocolLabel(node.protocol)} onClose={() => { if (!busy) onClose() }}>
    <form className="form" onSubmit={save}>
      <label>节点名称<input name="name" required maxLength={90} defaultValue={node.name} /></label>
      <div className="form-two">
        <label>服务器<input name="host" required maxLength={253} defaultValue={node.host} spellCheck={false} /></label>
        <label>端口<input name="port" type="number" min={1} max={65535} required defaultValue={node.port} /></label>
      </div>
      <label>替换连接配置（可选）<textarea name="replacement" rows={4} spellCheck={false} autoComplete="off"
        maxLength={32768} placeholder="粘贴新的分享链接或 Xray、sing-box 出站配置" /></label>
      <Err message={error} />
      <div className="modal-actions"><button className="button secondary" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? '保存中…' : '保存节点'}</button></div>
    </form>
  </Modal>
}
