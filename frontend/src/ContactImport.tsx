import { useState, type FormEvent } from 'react'
import { errorText, post, type Notify } from './api'
import { Avatar, Err } from './ui'

type Contact = { name?: string[]; tel?: string[] }
type ContactsNavigator = Navigator & { contacts?: { select(properties: string[], options: { multiple: boolean }): Promise<Contact[]> } }

function vCardContacts(value: string): Contact[] {
  return value.replace(/\r?\n[ \t]/g, '').split(/^END:VCARD\s*$/im).flatMap((card) => {
    const name = /^FN(?:;[^:]*)?:(.+)$/im.exec(card)?.[1]?.trim().replace(/\\([,;\\])/g, '$1')
    if (!name) return []
    const tel = [...card.matchAll(/^(?:[^.:\s]+\.)?TEL(?:;[^:]*)?:(.+)$/gim)].map((entry) => entry[1].trim())
    return [{ name: [name], tel }]
  })
}

function contactEntries(records: Contact[]) {
  const unique = new Map<string, string>()
  for (const record of records) {
    const name = (record.name?.[0] ?? '').replace(/[\r\n]+/g, ' ').trim()
    if (!name) continue
    for (const raw of record.tel ?? []) {
      const number = raw.replace(/^tel:/i, '').replace(/[\s().-]/g, '')
      if (/^\+[1-9][0-9]{5,14}$/.test(number)) unique.set(number, name.slice(0, 120))
    }
  }
  return Array.from(unique, ([number, name]) => `${number} ${name}`).join('\n')
}

export function ContactImportPanel({ path, notify }: { path: string; notify: Notify }) {
  const [entries, setEntries] = useState('')
  const [skipped, setSkipped] = useState<Set<number>>(new Set())
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [matched, setMatched] = useState<number | null>(null)
  const picker = (navigator as ContactsNavigator).contacts
  const rows = entries.split('\n').map((line) => line.trim()).filter(Boolean)
  const selected = rows.filter((_, index) => !skipped.has(index))

  function update(text: string) {
    setEntries(text)
    setSkipped(new Set())
    setConfirmed(false)
    setError('')
    setMatched(null)
  }

  function append(records: Contact[]) {
    const text = contactEntries(records)
    if (!text) { setError('没有读取到带国际区号的手机号。'); return }
    const combined = [entries.trim(), text].filter(Boolean).join('\n')
    if (combined.length > 4096 || combined.split('\n').length > 50) { setError('每次最多导入 50 条联系人，请分次选择。'); return }
    update(combined)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!confirmed || busy || !selected.length) return
    setBusy(true)
    setError('')
    try {
      const res = await post<{ user_ids?: number[] }>(`${path}/actions/contact_import`, {
        values: { entries: selected.join('\n') }, confirmed: true,
      })
      const count = (res.user_ids ?? []).filter(Boolean).length
      setMatched(count)
      setConfirmed(false)
      notify(`已匹配 ${count} 位 Telegram 联系人`)
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }

  return <form className="form" onSubmit={submit}>
    <label>读取 vCard 文件<input type="file" accept=".vcf,.vcard,text/vcard" disabled={busy} onChange={(event) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file) return
      if (file.size > 1024 * 1024) { setError('联系人文件不能超过 1 MB。'); return }
      setBusy(true)
      void file.text().then((value) => append(vCardContacts(value)))
        .catch((failure: unknown) => setError(errorText(failure))).finally(() => setBusy(false))
    }} /></label>
    {picker ? <button className="button secondary" type="button" disabled={busy} onClick={() => {
      setBusy(true)
      void picker.select(['name', 'tel'], { multiple: true }).then(append).catch((failure: unknown) => {
        if (!(failure instanceof DOMException && failure.name === 'AbortError')) setError(errorText(failure))
      }).finally(() => setBusy(false))
    }}>从系统通讯录选择</button> : null}
    <label>各行填写带国际区号的手机号和姓名
      <textarea required rows={3} maxLength={4096} value={entries} placeholder="+12025550123 陈雨" disabled={busy}
        onChange={(event) => update(event.target.value)} />
    </label>
    {rows.length ? <>
      <strong>已选 {selected.length} / {rows.length} 位联系人</strong>
      <div className="contact-preview">
        {rows.map((line, index) => {
          const [phone, ...parts] = line.split(' ')
          const name = parts.join(' ').trim()
          return <label key={index} className="native-request-row check-line">
            <Avatar name={name} small circle />
            <span className="native-request-meta"><strong>{name || '缺少姓名'}</strong><small>{phone}</small></span>
            <input type="checkbox" checked={!skipped.has(index)} disabled={busy} onChange={(event) => {
              const next = new Set(skipped)
              if (event.target.checked) next.delete(index)
              else next.add(index)
              setSkipped(next)
              setConfirmed(false)
              setError('')
              setMatched(null)
            }} />
          </label>
        })}
      </div>
      <label className="check-line"><input type="checkbox" checked={confirmed} disabled={busy || !selected.length}
        onChange={(event) => setConfirmed(event.target.checked)} />确认将所选联系人导入当前 Telegram 账号</label>
    </> : null}
    <Err message={error} />
    {matched !== null ? <div role="status" className="result">导入完成，已匹配 {matched} 位 Telegram 联系人</div> : null}
    <div className="modal-actions">
      <button type="submit" className="button primary" disabled={busy || !confirmed || !selected.length}>开始导入</button>
    </div>
  </form>
}
