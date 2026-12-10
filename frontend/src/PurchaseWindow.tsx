import { useState, type FormEvent } from 'react'
import { api, errorText, type InvoiceSource, type PurchaseKind, type PurchaseQuote } from './api'
import { EntityPicker, type Choice } from './EntityPicker'
import { Err, Modal } from './ui'

const options: Record<PurchaseKind, string> = { stars: '为自己购买 Stars', stars_gift: '赠送 Stars', premium_gift: '赠送 Premium' }

export function PurchaseWindow({ path, onClose, onInvoice }: { path: string; onClose: () => void; onInvoice: (source: InvoiceSource) => void }) {
  const [kind, setKind] = useState<PurchaseKind>('stars')
  const [recipient, setRecipient] = useState<Choice[]>([])
  const [text, setText] = useState('')
  const [quotes, setQuotes] = useState<PurchaseQuote[] | null>(null)
  const [demo, setDemo] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function reset() { setQuotes(null); setError('') }
  async function load(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (kind !== 'stars' && !recipient[0]) { setError('请选择收礼人'); return }
    reset(); setBusy(true)
    try {
      const result = await api<{ items: PurchaseQuote[]; demo: boolean }>(`${path}/purchase-options?kind=${kind}${kind === 'stars' ? '' : `&recipient=${recipient[0].value}`}`)
      setQuotes(result.items); setDemo(result.demo)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  return <Modal title="购买与赠礼" onClose={onClose}>
    <form className="form" onSubmit={(event) => void load(event)}>
      <label>购买类型<select disabled={busy} value={kind} onChange={(event) => { setKind(event.target.value as PurchaseKind); reset() }}>
        {Object.entries(options).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      {kind !== 'stars' ? <EntityPicker path={path} kind="people" label="收礼人" value={recipient}
        disabled={busy} onChange={(items) => { setRecipient(items); reset() }} /> : null}
      {kind === 'premium_gift' ? <label>赠礼留言（可选）<textarea value={text} maxLength={512} rows={2}
        onChange={(event) => setText(event.target.value)} /></label> : null}
      <button className="button secondary" disabled={busy}>{busy ? '正在获取价格…' : '查询价格'}</button>
      <Err message={error} />
    </form>
    {demo ? <p className="state-note">演示报价仅供预览。</p> : null}
    {quotes?.length ? <div className="story-controls">{quotes.map((quote) => {
      const currency = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: quote.currency });
      const price = currency.format(quote.amount / 10 ** (currency.resolvedOptions().maximumFractionDigits ?? 2))
      const label = kind === 'premium_gift' ? `${quote.quantity} 个月` : `${quote.quantity} Stars`
      return <button key={`${quote.quantity}:${quote.currency}:${quote.amount}`} className="button secondary compact" disabled={demo}
        onClick={() => onInvoice({ purchase: { ...quote, kind, recipient: kind === 'stars' ? undefined : Number(recipient[0].value), text } })}>{label} · {price}</button>
    })}</div> : quotes ? <p className="muted">Telegram 暂未返回可购买的选项。</p> : null}
  </Modal>
}
