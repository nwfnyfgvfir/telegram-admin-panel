import { useDeferredValue, useState, type FormEvent } from 'react'
import { Network, Pencil, Plus, Search, Trash2, Zap } from 'lucide-react'
import { api, errorText, post, type Gateway, type Notify, type ProxyCheck, type ProxyNode, type Workspace } from './api'
import { dateLabel, Empty, Err, ExitValue, Modal } from './ui'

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

type ImportResult = { items: ProxyNode[]; errors: { line: number; message: string }[] }

export function ProxyNodes({ data, onChange, notify }: { data: Workspace; onChange: () => void; notify: Notify }) {
  const [search, setSearch] = useState('')
  const [importing, setImporting] = useState(false)
  const [editing, setEditing] = useState<ProxyNode | null>(null)
  const [removing, setRemoving] = useState<ProxyNode | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [checks, setChecks] = useState<Record<string, ProxyCheck>>({})
  const [testing, setTesting] = useState(() => new Set<string>())
  const query = useDeferredValue(search).trim().toLowerCase()
  const nodes = data.proxy_nodes ?? []
  const filtered = nodes.filter((node) => [node.name, node.host, node.protocol].some((value) => value.toLowerCase().includes(query)))
  const assigned = new Map<string, number>()
  data.accounts.forEach(({ proxy_node_id }) => {
    if (proxy_node_id) assigned.set(proxy_node_id, (assigned.get(proxy_node_id) ?? 0) + 1)
  })
  async function check(node: ProxyNode) {
    setTesting((old) => new Set(old).add(node.id))
    try {
      const result = await post<ProxyCheck>(`/proxy-nodes/${node.id}/check`)
      setChecks((prior) => ({ ...prior, [node.id]: result }))
    } catch (error) { notify(errorText(error), 'error') }
    finally {
      setTesting((old) => { const next = new Set(old); next.delete(node.id); return next })
    }
  }
  async function remove() {
    if (!removing) return
    setDeleting(true)
    setDeleteError('')
    try {
      await api(`/proxy-nodes/${removing.id}`, { method: 'DELETE' })
      setRemoving(null)
      notify('节点已移除')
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
          value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      </div> : null}
      {filtered.length ? <div className="table-scroll"><table className="node-table">
        <thead><tr><th>节点</th><th>协议</th><th>出口 IP</th><th>延迟</th><th>账号绑定</th><th className="right">操作</th></tr></thead>
        <tbody>{filtered.map((node) => {
          const checkResult = checks[node.id] ?? node.check
          const pending = testing.has(node.id)
          const count = assigned.get(node.id) ?? 0
          return <tr key={node.id}>
            <td><div className="node-title"><Network size={16} /><span><strong>{node.name}</strong>
              <small>{node.host}:{node.port}</small></span></div></td>
            <td>{protocolLabel(node.protocol)}</td>
            <td><div className="node-status">{checkResult?.ip ? <ExitValue route={checkResult} /> : null}
              <small className={checkResult?.status === 'blocked' ? 'negative' : 'muted'} role={pending ? 'status' : undefined}>
                {pending ? '检测中…' : checkResult?.reason || (checkResult?.checked_at ? dateLabel(checkResult.checked_at) : '尚未检测')}
              </small></div></td>
            <td>{checkResult?.latency_ms != null ? <code>{checkResult.latency_ms} ms</code> : '—'}</td>
            <td><span className="node-mobile-label">绑定 </span>{count}<span className="node-mobile-label"> 个账号</span></td>
            <td><div className="row-actions">
              <button className="button secondary compact" disabled={pending} aria-label={`检测${node.name}`} onClick={() => void check(node)}>
                <Zap size={15} />检测出口
              </button>
              <button className="icon-button" disabled={pending} aria-label={`编辑${node.name}`} title="编辑" onClick={() => setEditing(node)}><Pencil size={16} /></button>
              <button className="icon-button" disabled={pending || count > 0} aria-label={`移除${node.name}`}
                title={count ? '请先更换已绑定账号的出口' : '移除节点'} onClick={() => { setDeleteError(''); setRemoving(node) }}><Trash2 size={16} /></button>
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
    {removing ? <Modal title="移除节点" description={removing.name} onClose={() => { if (!deleting) setRemoving(null) }}>
      <Err message={deleteError} /><div className="modal-actions">
        <button className="button secondary" disabled={deleting} onClick={() => setRemoving(null)}>取消</button>
        <button className="button danger" disabled={deleting} onClick={() => void remove()}>移除节点</button>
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
      {result?.items.length ? <p role="status">已导入 {result.items.length} 个节点</p> : <label>节点内容
        <textarea autoFocus required rows={8} maxLength={196608} spellCheck={false} autoComplete="off"
          placeholder="每行一条分享链接，例如 vmess://、vless://、ss://、trojan://、hysteria2://"
          value={content} disabled={busy} onChange={(event) => { setContent(event.target.value); setResult(null) }} /></label>}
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
