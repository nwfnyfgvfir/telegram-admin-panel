import { useState, type FormEvent } from 'react'
import { CircleCheck, Globe2, Layers3, Pencil, Plus, Server, Trash2 } from 'lucide-react'
import { api, errorText, post, type Gateway, type Notify, type Workspace } from './api'
import { Empty, Err, ExitValue, Modal } from './ui'

type CheckResult = { state: 'available' | 'unavailable' | 'demo'; message: string; ip?: string }
type GatewayCheck = { connected: true; ip: string } | { connected: false; demo: true }

export function Gateways({ data, onChange, notify }: { data: Workspace; onChange: () => void; notify: Notify }) {
  const [editor, setEditor] = useState<Gateway | 'new' | null>(null)
  const [remove, setRemove] = useState<Gateway | null>(null)
  const [checking, setChecking] = useState('')
  const [checked, setChecked] = useState<Record<string, CheckResult>>({})
  const [error, setError] = useState('')
  function clearCheck(gatewayId: string) {
    setChecked((old) => {
      const next = { ...old }
      delete next[gatewayId]
      return next
    })
  }
  async function check(gateway: Gateway) {
    setChecking(gateway.id)
    clearCheck(gateway.id)
    try {
      const result = await post<GatewayCheck>(`/gateways/${gateway.id}/check`)
      const status: CheckResult = result.connected
        ? { state: 'available', message: '代理可用', ip: result.ip }
        : { state: 'demo', message: '请在正式模式执行代理检查' }
      setChecked((old) => ({ ...old, [gateway.id]: status }))
    } catch (error) {
      setChecked((old) => ({ ...old, [gateway.id]: { state: 'unavailable', message: errorText(error) } }))
    } finally { setChecking('') }
  }
  async function erase() {
    if (!remove) return
    setError('')
    setChecking(remove.id)
    try {
      await api(`/gateways/${remove.id}`, { method: 'DELETE' })
      clearCheck(remove.id)
      setRemove(null)
      onChange()
      notify('网关已移除')
    } catch (error) { setError(errorText(error)) }
    finally { setChecking('') }
  }
  return <>
    <section className="page-title"><div><h1>Resin 网关</h1><p>配置 SOCKS5 代理，检查连通性和出口 IP。</p></div>
      <button className="button primary" onClick={() => setEditor('new')}><Plus size={18} />添加网关</button></section>
    {data.gateways.length ? <div className="gateway-grid">{data.gateways.map((gateway) => {
      const result = checked[gateway.id]
      return <article className="panel gateway-card" key={gateway.id}>
        <div className="gateway-card-title">
          <span className="metric-icon green"><Server size={21} /></span>
          <div><h2>{gateway.name}</h2><code>{gateway.host}:{gateway.port}</code></div>
        </div>
        <dl>
          <div><dt><Layers3 size={15} />Platform</dt><dd>{gateway.platform}</dd></div>
          <div><dt><Globe2 size={15} />账号绑定</dt><dd>{data.accounts.filter((a) => a.gateway_id === gateway.id).length}</dd></div>
        </dl>
        {result ? <div role="status" className={`gateway-result ${result.state === 'available' ? 'positive' : result.state === 'unavailable' ? 'negative' : ''}`}>
          {result.state === 'available' ? <CircleCheck size={15} /> : null}{result.message}
          {result.ip ? <ExitValue route={{ status: 'verified', ip: result.ip }} /> : null}
        </div> : null}
        <div className="gateway-card-actions">
          <button className="button secondary compact" disabled={!!checking} onClick={() => void check(gateway)}>
            {checking === gateway.id ? '检测中…' : '检测代理'}
          </button>
          <button className="button secondary compact" disabled={!!checking} aria-label={`编辑${gateway.name}`} onClick={() => setEditor(gateway)}>
            <Pencil size={15} />编辑
          </button>
          <button className="icon-button" disabled={!!checking} aria-label={`移除${gateway.name}`} onClick={() => { setError(''); setRemove(gateway) }}>
            <Trash2 size={17} />
          </button>
        </div>
      </article>
    })}</div> : <div className="panel"><Empty title="还没有 Resin 网关"><button className="button secondary" onClick={() => setEditor('new')}><Plus size={17} />添加网关</button></Empty></div>}
    {editor ? <GatewayEditor gateway={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)} onSaved={() => {
      if (editor !== 'new') clearCheck(editor.id)
      setEditor(null)
      onChange()
      notify(editor === 'new' ? '网关已添加' : '网关已更新')
    }} /> : null}
    {remove ? <Modal title="移除 Resin 网关" description={remove.name} onClose={() => setRemove(null)}>
      <Err message={error} /><div className="modal-actions">
        <button className="button secondary" onClick={() => setRemove(null)}>取消</button>
        <button className="button danger" disabled={!!checking} onClick={() => void erase()}>确认移除</button></div>
    </Modal> : null}
  </>
}

function GatewayEditor({ gateway, onClose, onSaved }: { gateway?: Gateway; onClose: () => void; onSaved: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = Object.fromEntries(new FormData(event.currentTarget))
    if (values.proxy_token === '') delete values.proxy_token
    const body = { ...values, port: Number(values.port) }
    setBusy(true)
    setError('')
    try {
      if (gateway) await api(`/gateways/${gateway.id}`, { method: 'PUT', body: JSON.stringify(body) })
      else await post('/gateways', body)
      onSaved()
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Modal title={gateway ? '编辑 Resin 网关' : '添加 Resin 网关'} onClose={onClose}>
    <form className="form" onSubmit={save}>
      <label>名称<input name="name" required autoFocus defaultValue={gateway?.name} placeholder="主要出口" /></label>
      <div className="form-two"><label>SOCKS5 主机<input name="host" required defaultValue={gateway?.host} placeholder="resin.example.com" /></label>
        <label>端口<input name="port" type="number" min="1" max="65535" defaultValue={gateway?.port ?? 2260} required /></label></div>
      <label>Platform<input name="platform" required defaultValue={gateway?.platform ?? 'Default'} /></label>
      <label>Proxy Token<input name="proxy_token" type="password" required={!gateway} autoComplete="new-password"
        placeholder={gateway ? '留空保留现有令牌' : undefined} /></label>
      <Err message={error} /><div className="modal-actions"><button type="button" className="button secondary" onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy}>{busy ? '保存中…' : '保存网关'}</button></div>
    </form>
  </Modal>
}
