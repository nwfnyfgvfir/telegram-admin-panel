import { useState, type FormEvent } from 'react'
import { CircleCheck, Globe2, Layers3, Plus, Server, Trash2 } from 'lucide-react'
import { api, errorText, post, type Gateway, type Notify, type Workspace } from './api'
import { Empty, Err, Modal } from './ui'

export function Gateways({ data, onChange, notify }: { data: Workspace; onChange: () => void; notify: Notify }) {
  const [add, setAdd] = useState(false)
  const [remove, setRemove] = useState<Gateway | null>(null)
  const [checking, setChecking] = useState('')
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [error, setError] = useState('')
  async function check(gateway: Gateway) {
    setChecking(gateway.id)
    try {
      await post(`/gateways/${gateway.id}/check`)
      setChecked((old) => ({ ...old, [gateway.id]: true }))
      notify('Resin 管理接口和 Platform 可用')
    } catch (error) {
      setChecked((old) => ({ ...old, [gateway.id]: false }))
      notify(errorText(error), 'error')
    } finally { setChecking('') }
  }
  async function erase() {
    if (!remove) return
    setError('')
    setChecking(remove.id)
    try {
      await api(`/gateways/${remove.id}`, { method: 'DELETE' })
      setRemove(null)
      onChange()
      notify('网关已移除')
    } catch (error) { setError(errorText(error)) }
    finally { setChecking('') }
  }
  return <>
    <section className="page-title"><div><h1>Resin 网关</h1><p>配置 SOCKS5 数据面与管理地址，按账号核对粘性出口。</p></div>
      <button className="button primary" onClick={() => setAdd(true)}><Plus size={18} />添加网关</button></section>
    {data.gateways.length ? <div className="gateway-grid">{data.gateways.map((gateway) => <article className="panel gateway-card" key={gateway.id}>
      <div className="gateway-card-title"><span className="metric-icon green"><Server size={21} /></span><div><h2>{gateway.name}</h2><code>{gateway.host}:{gateway.port}</code></div></div>
      <dl><div><dt><Layers3 size={15} />Platform</dt><dd>{gateway.platform}</dd></div><div><dt><Globe2 size={15} />账号绑定</dt><dd>{data.accounts.filter((a) => a.gateway_id === gateway.id).length}</dd></div></dl>
      {checked[gateway.id] !== undefined ? <div className={`gateway-result ${checked[gateway.id] ? 'positive' : 'negative'}`}>
        {checked[gateway.id] ? <><CircleCheck size={15} />控制面可用</> : '控制面不可用'}</div> : null}
      <div className="gateway-card-actions"><button className="button secondary compact" disabled={!!checking} onClick={() => void check(gateway)}>{checking === gateway.id ? '检测中…' : '检测管理接口'}</button>
        <button className="icon-button" aria-label={`移除${gateway.name}`} onClick={() => { setError(''); setRemove(gateway) }}><Trash2 size={17} /></button></div>
    </article>)}</div> : <div className="panel"><Empty title="还没有 Resin 网关"><button className="button secondary" onClick={() => setAdd(true)}><Plus size={17} />添加网关</button></Empty></div>}
    {add ? <GatewayEditor onClose={() => setAdd(false)} onSaved={() => { setAdd(false); onChange(); notify('网关已添加') }} /> : null}
    {remove ? <Modal title="移除 Resin 网关" description={remove.name} onClose={() => setRemove(null)}>
      <Err message={error} /><div className="modal-actions">
        <button className="button secondary" onClick={() => setRemove(null)}>取消</button>
        <button className="button danger" disabled={!!checking} onClick={() => void erase()}>确认移除</button></div>
    </Modal> : null}
  </>
}

function GatewayEditor({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true)
    setError('')
    try {
      await post('/gateways', { ...values, port: Number(values.port) })
      onSaved()
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title="添加 Resin 网关" onClose={onClose}>
    <form className="form" onSubmit={save}>
      <label>名称<input name="name" required autoFocus placeholder="主要出口" /></label>
      <div className="form-two"><label>SOCKS5 主机<input name="host" required placeholder="resin.example.com" /></label>
        <label>端口<input name="port" type="number" min="1" max="65535" defaultValue={2260} required /></label></div>
      <label>管理地址<input name="admin_url" type="url" required placeholder="https://resin.example.com" /></label>
      <label>Platform<input name="platform" required defaultValue="Default" /></label>
      <label>Proxy Token<input name="proxy_token" type="password" required autoComplete="new-password" /></label>
      <label>Admin Token<input name="admin_token" type="password" required autoComplete="new-password" /></label>
      <Err message={error} /><div className="modal-actions"><button type="button" className="button secondary" onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? '保存中…' : '保存网关'}</button></div>
    </form>
  </Modal>
}
