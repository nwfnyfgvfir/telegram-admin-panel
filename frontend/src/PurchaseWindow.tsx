import { useEffect, useState, type FormEvent } from 'react'
import { Crown, Gift, History, Sparkles } from 'lucide-react'
import { api, errorText, post, type InvoiceSource, type PurchaseKind, type PurchaseQuote } from './api'
import { EntityPicker, type Choice } from './EntityPicker'
import { dateLabel, Err } from './ui'

const options: Record<PurchaseKind, string> = { stars: '为自己购买 Stars', stars_gift: '赠送 Stars', premium_gift: '赠送 Premium' }

const PREMIUM_FEATURE_LABELS: Record<string, string> = {
  premiumFeatureIncreasedLimits: '翻倍上限（频道、文件夹、置顶对话等）',
  premiumFeatureIncreasedUploadFileSize: '单文件上传扩容至 4 GB',
  premiumFeatureImprovedDownloadSpeed: '不限速极速下载',
  premiumFeatureVoiceRecognition: '语音与视频消息转文字',
  premiumFeatureDisabledAds: '隐藏公开频道赞助广告',
  premiumFeatureUniqueReactions: '专属动态表情回应',
  premiumFeatureUniqueStickers: '专属高级贴纸特效',
  premiumFeatureCustomEmoji: '自定义动态 Emoji 与状态徽章',
  premiumFeatureAdvancedChatManagement: '高级对话文件夹与归档管理',
  premiumFeatureProfileBadge: '个人资料 Premium 认证星标',
  premiumFeatureAnimatedProfilePhoto: '动态视频头像',
  premiumFeatureAppIcons: '专属应用图标',
  premiumFeatureRealTimeChatTranslation: '聊天实时翻译',
  premiumFeatureUpgradedStories: '高级故事特权与隐身浏览',
}

type StarTx = { id?: string; date?: number; star_amount?: { star_count?: number }; type?: { '@type'?: string } }
type GiftItem = { id?: string; star_count?: number; remaining_count?: number; total_count?: number; sticker?: { emoji?: string } }

function txTypeLabel(kind?: string): string {
  if (!kind) return 'Stars 交易'
  const clean = kind.replace(/^starTransactionType/, '')
  const map: Record<string, string> = {
    AppStoreDeposit: 'App Store 充值',
    GooglePlayDeposit: 'Google Play 充值',
    FragmentDeposit: 'Fragment 充值',
    FragmentWithdrawal: 'Fragment 提现',
    GiftPurchase: '购买礼物',
    GiftSale: '出售礼物',
    BotPaidMediaPurchase: '购买机器人付费媒体',
    ChannelPaidMediaPurchase: '购买频道付费媒体',
    ChannelPaidReactionSend: '频道 Stars 超级回应',
    ChannelSubscriptionPurchase: '频道订阅',
  }
  return map[clean] ?? clean
}

type PriceOption = { star_count?: number; month_count?: number; currency: string; amount: number }

function priceLabel({ currency, amount }: Pick<PriceOption, 'currency' | 'amount'>) {
  if (currency === 'XTR') return `${amount} ★`
  const formatter = new Intl.NumberFormat('zh-CN', { style: 'currency', currency })
  return formatter.format(amount / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2))
}

function PriceList({ path, premium, onBuy }: { path: string; premium?: boolean; onBuy: () => void }) {
  const [prices, setPrices] = useState<PriceOption[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void api<{ options?: PriceOption[] }>(`${path}/actions/${premium ? 'premium_gifts' : 'star_options'}`, {
      method: 'POST', body: '{}', signal: controller.signal,
    }).then((data) => { if (!controller.signal.aborted) setPrices(data.options ?? []) })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorText(failure)) })
    return () => controller.abort()
  }, [path, premium])
  return <div className="native-subcard form">
    <div className="native-status-row">
      <strong>{premium ? 'Premium 赠礼选项' : 'Stars 购买选项'}</strong>
      <button type="button" className="button secondary compact" onClick={onBuy}>{premium ? '选择收礼人' : '购买 Stars'}</button>
    </div>
    {error ? <Err message={error} /> : !prices ? <p role="status">正在读取价格…</p> : !prices.length ? <p className="muted">暂无可用选项</p>
      : prices.map((item, index) => <div className="native-status-row" key={index}>
        <span>{premium ? `${item.month_count} 个月` : `${item.star_count} Stars`}</span>
        <strong>{priceLabel(item)}</strong>
      </div>)}
  </div>
}

export function PurchaseWindow({ path, onInvoice }: { path: string; onInvoice: (source: InvoiceSource) => void }) {
  const [tab, setTab] = useState<'buy' | 'stars' | 'gifts' | 'premium'>('buy')
  const [kind, setKind] = useState<PurchaseKind>('stars')
  const [recipient, setRecipient] = useState<Choice[]>([])
  const [text, setText] = useState('')
  const [quotes, setQuotes] = useState<PurchaseQuote[] | null>(null)
  const [demo, setDemo] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [starBalance, setStarBalance] = useState<number | null>(null)
  const [transactions, setTransactions] = useState<StarTx[]>([])
  const [txOffset, setTxOffset] = useState('')
  const [loadingTab, setLoadingTab] = useState(false)

  const [gifts, setGifts] = useState<GiftItem[]>([])
  const [premiumText, setPremiumText] = useState('')
  const [premiumFeatures, setPremiumFeatures] = useState<string[]>([])

  function reset() { setQuotes(null); setError(''); setDemo(false) }
  function buy(next: PurchaseKind) {
    reset()
    setKind(next)
    setTab('buy')
  }

  useEffect(() => {
    setError('')
    if (tab === 'buy') return
    const controller = new AbortController()
    setLoadingTab(true)
    if (tab === 'stars') {
      void api<{ star_amount?: { star_count?: number }; transactions?: StarTx[]; next_offset?: string }>(`${path}/actions/stars`, {
        method: 'POST', body: JSON.stringify({ values: { offset: '' } }), signal: controller.signal,
      }).then((res) => {
        if (controller.signal.aborted) return
        setStarBalance(res.star_amount?.star_count ?? null)
        setTransactions(res.transactions ?? [])
        setTxOffset(res.next_offset ?? '')
      }).catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
        .finally(() => { if (!controller.signal.aborted) setLoadingTab(false) })
    } else if (tab === 'gifts') {
      void api<{ gifts?: GiftItem[] }>(`${path}/actions/gift_catalog`, {
        method: 'POST', body: JSON.stringify({ values: {} }), signal: controller.signal,
      }).then((res) => { if (!controller.signal.aborted) setGifts(res.gifts ?? []) })
        .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)) })
        .finally(() => { if (!controller.signal.aborted) setLoadingTab(false) })
    } else {
      void Promise.allSettled([
        api<{ state?: string | { text?: string } }>(`${path}/actions/premium`, { method: 'POST', body: JSON.stringify({ values: {} }), signal: controller.signal }),
        api<{ features?: { '@type'?: string }[] }>(`${path}/actions/premium_features`, { method: 'POST', body: JSON.stringify({ values: {} }), signal: controller.signal }),
      ]).then(([stateRes, featRes]) => {
        if (controller.signal.aborted) return
        if (stateRes.status === 'rejected') setError(errorText(stateRes.reason))
        else if (featRes.status === 'rejected') setError(errorText(featRes.reason))
        if (stateRes.status === 'fulfilled') {
          const st = stateRes.value.state
          setPremiumText(typeof st === 'string' ? st : st?.text || 'Telegram Premium')
        }
        if (featRes.status === 'fulfilled') {
          setPremiumFeatures((featRes.value.features ?? []).map((f) => f['@type'] || '').filter(Boolean))
        }
      }).finally(() => { if (!controller.signal.aborted) setLoadingTab(false) })
    }
    return () => controller.abort()
  }, [path, tab])

  async function loadMoreTx() {
    if (!txOffset || loadingTab) return
    setLoadingTab(true)
    try {
      const res = await post<{ transactions?: StarTx[]; next_offset?: string }>(`${path}/actions/stars`, { values: { offset: txOffset } })
      setTransactions((old) => [...old, ...(res.transactions ?? [])])
      setTxOffset(res.next_offset ?? '')
    } catch (failure) { setError(errorText(failure)) }
    finally { setLoadingTab(false) }
  }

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

  return <>
    <div className="native-tabs" role="tablist" aria-label="Stars 与 Premium">
      <button type="button" role="tab" disabled={busy} aria-selected={tab === 'buy'} className={`native-tab${tab === 'buy' ? ' active' : ''}`} onClick={() => setTab('buy')}>
        <Sparkles size={15} />购买与赠礼
      </button>
      <button type="button" role="tab" disabled={busy} aria-selected={tab === 'stars'} className={`native-tab${tab === 'stars' ? ' active' : ''}`} onClick={() => setTab('stars')}>
        <History size={15} />Stars 流水
      </button>
      <button type="button" role="tab" disabled={busy} aria-selected={tab === 'gifts'} className={`native-tab${tab === 'gifts' ? ' active' : ''}`} onClick={() => setTab('gifts')}>
        <Gift size={15} />礼物目录
      </button>
      <button type="button" role="tab" disabled={busy} aria-selected={tab === 'premium'} className={`native-tab${tab === 'premium' ? ' active' : ''}`} onClick={() => setTab('premium')}>
        <Crown size={15} />Premium 权益
      </button>
    </div>

    {tab === 'buy' ? (
      <>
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
          const label = kind === 'premium_gift' ? `${quote.quantity} 个月` : `${quote.quantity} Stars`
          return <button key={`${quote.quantity}:${quote.currency}:${quote.amount}`} className="button secondary compact" disabled={demo}
            onClick={() => onInvoice({ purchase: { ...quote, kind, recipient: kind === 'stars' ? undefined : Number(recipient[0].value), text } })}>{label} · {priceLabel(quote)}</button>
        })}</div> : quotes ? <p className="muted">Telegram 暂未返回可购买的选项。</p> : null}
      </>
    ) : tab === 'stars' ? (
      <div className="form">
        <Err message={error} />
        {starBalance !== null ? (
          <div className="native-subcard">
            <div className="native-status-row">
              <strong>当前 Stars 余额</strong>
              <span className="member-role-badge admin">{starBalance.toLocaleString('zh-CN')} ★</span>
            </div>
          </div>
        ) : null}
        <PriceList path={path} onBuy={() => buy('stars')} />
        {loadingTab && !transactions.length ? <p className="muted">正在读取 Stars 交易流水…</p>
          : !transactions.length ? <p className="muted">暂无 Stars 交易记录。</p>
          : (
            <div className="native-card-list">
              {transactions.map((tx, idx) => {
                const count = tx.star_amount?.star_count ?? 0
                return (
                  <div key={tx.id ?? idx} className="native-request-row">
                    <div className="native-request-meta">
                      <strong>{txTypeLabel(tx.type?.['@type'])}</strong>
                      <small>{tx.date ? dateLabel(tx.date) : '—'}</small>
                    </div>
                    <strong className={count >= 0 ? 'stats-delta up' : 'stats-delta down'}>
                      {count >= 0 ? `+${count}` : count} ★
                    </strong>
                  </div>
                )
              })}
            </div>
          )}
        {txOffset ? <button type="button" className="button secondary compact" disabled={loadingTab} onClick={() => void loadMoreTx()}>加载更多流水</button> : null}
      </div>
    ) : tab === 'gifts' ? (
      <div className="form">
        <Err message={error} />
        {loadingTab ? <p className="muted">正在读取礼物目录…</p>
          : !gifts.length ? <p className="muted">当前暂无可展示的礼物目录。</p>
          : (
            <div className="gift-catalog-grid">
              {gifts.map((gift, idx) => (
                <div key={gift.id ?? idx} className="gift-catalog-card">
                  <span className="gift-catalog-emoji">{gift.sticker?.emoji || '🎁'}</span>
                  <strong>{gift.star_count ?? 0} ★</strong>
                  <small>{gift.remaining_count != null && gift.total_count != null ? `剩余 ${gift.remaining_count}/${gift.total_count}` : '可赠送'}</small>
                </div>
              ))}
            </div>
          )}
      </div>
    ) : (
      <div className="form">
        <Err message={error} />
        {loadingTab ? <p className="muted">正在读取 Premium 信息…</p> : (
          <>
            {premiumText ? <div className="native-subcard"><p style={{ fontSize: 13.5 }}>{premiumText}</p></div> : null}
            <PriceList path={path} premium onBuy={() => buy('premium_gift')} />
            {premiumFeatures.length ? (
              <div className="native-card-list">
                {premiumFeatures.map((feat) => (
                  <div key={feat} className="native-request-row">
                    <Crown size={15} style={{ color: 'var(--green)', flexShrink: 0 }} />
                    <span style={{ fontSize: 13 }}>{PREMIUM_FEATURE_LABELS[feat] ?? feat.replace(/^premiumFeature/, '')}</span>
                  </div>
                ))}
              </div>
            ) : <p className="muted">暂无可展示的 Premium 功能清单。</p>}
          </>
        )}
      </div>
    )}
  </>
}
