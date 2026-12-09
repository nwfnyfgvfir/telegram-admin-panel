import { useState } from 'react'
import { errorText } from './api'
import { Err } from './ui'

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

export function ContactImport() {
  const [entries, setEntries] = useState('')
  const [why, setWhy] = useState('')
  const picker = (navigator as ContactsNavigator).contacts
  function append(records: Contact[]) {
    const text = contactEntries(records)
    if (!text) { setWhy('没有读取到带国际区号的手机号。'); return }
    const combined = [entries.trim(), text].filter(Boolean).join('\n')
    if (combined.length > 4096 || combined.split('\n').length > 50) { setWhy('每次最多导入 50 条联系人，请分次选择。'); return }
    setEntries(combined); setWhy('')
  }
  return <>
    <label>各行填写带国际区号的手机号和姓名<textarea required name="entries" rows={5} maxLength={4096} value={entries}
      onChange={(event) => setEntries(event.target.value)} /></label>
    <label>读取 vCard 文件<input type="file" accept=".vcf,.vcard,text/vcard" onChange={(event) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (!file) return
      if (file.size > 1024 * 1024) { setWhy('联系人文件不能超过 1 MB。'); return }
      void file.text().then((value) => append(vCardContacts(value))).catch((failure: unknown) => setWhy(errorText(failure)))
    }} /></label>
    {picker ? <button className="button secondary" type="button" onClick={() => {
      void picker.select(['name', 'tel'], { multiple: true }).then(append).catch((failure: unknown) => {
        if (!(failure instanceof DOMException && failure.name === 'AbortError')) setWhy(errorText(failure))
      })
    }}>从系统通讯录选择</button> : null}
    <Err message={why} />
  </>
}
