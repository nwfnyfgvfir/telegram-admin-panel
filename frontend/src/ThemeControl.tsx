import { useEffect, useState } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'
import { Modal } from './ui'

const THEME_KEY = 'telegram-panel-appearance'
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
const THEMES = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
] as const
type Theme = typeof THEMES[number]['value']

function savedTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch { /* Browsers can disable local storage. */ }
  return 'system'
}

function applyTheme(theme: Theme) {
  const isDark = theme === 'dark' || (theme === 'system' && systemTheme.matches)
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
}

applyTheme(savedTheme())

export function useTheme() {
  const [theme, setTheme] = useState(savedTheme)
  useEffect(() => {
    const sync = () => applyTheme(theme)
    sync()
    if (theme !== 'system') return
    systemTheme.addEventListener('change', sync)
    return () => systemTheme.removeEventListener('change', sync)
  }, [theme])

  function choose(value: Theme) {
    applyTheme(value)
    setTheme(value)
    try { localStorage.setItem(THEME_KEY, value) }
    catch { /* Keep the preference for this page. */ }
  }
  return { theme, choose }
}

export function ThemeControl({ theme, choose }: ReturnType<typeof useTheme>) {
  const [open, setOpen] = useState(false)
  const Icon = THEMES.find(({ value }) => value === theme)?.icon ?? Monitor
  return <>
    <button type="button" className="icon-button" title="外观设置" aria-label="外观设置" aria-haspopup="dialog"
      onClick={() => setOpen(true)}><Icon size={18} /></button>
    {open ? <Modal title="外观" onClose={() => setOpen(false)}>
      <fieldset className="theme-options">
        <legend className="sr-only">主题模式</legend>
        {THEMES.map(({ value, label, icon: OptionIcon }) => <label key={value} className="theme-option">
          <input type="radio" name="theme-mode" value={value} checked={theme === value} onChange={() => choose(value)} />
          <OptionIcon size={18} />{label}
        </label>)}
      </fieldset>
    </Modal> : null}
  </>
}
