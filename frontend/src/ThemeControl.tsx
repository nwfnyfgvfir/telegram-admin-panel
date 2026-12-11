import { useEffect, useState } from 'react'
import { Check, Monitor, Moon, Sun } from 'lucide-react'
import { Modal } from './ui'

const THEME_KEY = 'telegram-panel-appearance'
const LIGHT_PALETTE_KEY = 'telegram-panel-light-palette'
const DARK_PALETTE_KEY = 'telegram-panel-dark-palette'

const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')

const MODES = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
] as const

export const LIGHT_PALETTES = [
  { id: 'porcelain', name: '清雪翡翠', desc: '洁净瓷白 · 翡翠绿', themeColor: '#ffffff', swatches: ['#f1f4f7', '#ffffff', '#14845e'] },
  { id: 'day', name: '晴空电报', desc: '冰蓝白 · Telegram 蓝', themeColor: '#ffffff', swatches: ['#eef4fa', '#ffffff', '#2285e0'] },
  { id: 'editorial', name: '纸墨极简', desc: '曜石侧栏 · 纯白工作区', themeColor: '#ffffff', swatches: ['#131316', '#ffffff', '#0e857a'] },
  { id: 'paper', name: '暖纸米白', desc: '低刺眼暖白 · 鼠尾草绿', themeColor: '#fbf9f4', swatches: ['#eeeae1', '#fdfcf9', '#1f7d5b'] },
] as const

export const DARK_PALETTES = [
  { id: 'graphite', name: '石墨深空', desc: '中性石墨 · 翡翠绿', themeColor: '#14181e', swatches: ['#0b0e12', '#181c23', '#1a9b71'] },
  { id: 'midnight', name: '午夜电报', desc: '深海蓝灰 · Telegram 蓝', themeColor: '#121c29', swatches: ['#0a1019', '#17212e', '#2980d6'] },
  { id: 'obsidian', name: '曜石极简', desc: '纯黑灰 · 松石青', themeColor: '#101014', swatches: ['#070709', '#141418', '#0f8e82'] },
  { id: 'espresso', name: '暖炭护眼', desc: '低蓝光暖炭 · 鼠尾草绿', themeColor: '#1a1815', swatches: ['#11100e', '#1f1d19', '#258d64'] },
] as const

export type ThemeMode = typeof MODES[number]['value']
export type LightPalette = typeof LIGHT_PALETTES[number]['id']
export type DarkPalette = typeof DARK_PALETTES[number]['id']

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key) }
  catch { return null }
}

function writeStorage(key: string, value: string) {
  try { localStorage.setItem(key, value) }
  catch { /* Keep preference in memory when storage is unavailable. */ }
}

function savedMode(): ThemeMode {
  const saved = readStorage(THEME_KEY)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

function savedLightPalette(): LightPalette {
  const saved = readStorage(LIGHT_PALETTE_KEY)
  return LIGHT_PALETTES.some((item) => item.id === saved) ? (saved as LightPalette) : 'porcelain'
}

function savedDarkPalette(): DarkPalette {
  const saved = readStorage(DARK_PALETTE_KEY)
  return DARK_PALETTES.some((item) => item.id === saved) ? (saved as DarkPalette) : 'graphite'
}

function applyAppearance(mode: ThemeMode, lightPalette: LightPalette, darkPalette: DarkPalette) {
  const isDark = mode === 'dark' || (mode === 'system' && systemTheme.matches)
  const paletteId = isDark ? darkPalette : lightPalette
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
  document.documentElement.dataset.palette = paletteId
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  const palette = isDark
    ? DARK_PALETTES.find((item) => item.id === darkPalette)
    : LIGHT_PALETTES.find((item) => item.id === lightPalette)
  if (meta && palette) meta.content = palette.themeColor
}

applyAppearance(savedMode(), savedLightPalette(), savedDarkPalette())

export function useTheme() {
  const [theme, setTheme] = useState<ThemeMode>(savedMode)
  const [lightPalette, setLightPalette] = useState<LightPalette>(savedLightPalette)
  const [darkPalette, setDarkPalette] = useState<DarkPalette>(savedDarkPalette)
  const [systemDark, setSystemDark] = useState(() => systemTheme.matches)

  useEffect(() => {
    const sync = () => {
      setSystemDark(systemTheme.matches)
      applyAppearance(theme, lightPalette, darkPalette)
    }
    sync()
    systemTheme.addEventListener('change', sync)
    return () => systemTheme.removeEventListener('change', sync)
  }, [theme, lightPalette, darkPalette])

  function choose(value: ThemeMode) {
    applyAppearance(value, lightPalette, darkPalette)
    setTheme(value)
    writeStorage(THEME_KEY, value)
  }

  function chooseLightPalette(value: LightPalette) {
    const nextMode: ThemeMode = resolvedDark ? 'light' : theme
    applyAppearance(nextMode, value, darkPalette)
    setLightPalette(value)
    writeStorage(LIGHT_PALETTE_KEY, value)
    if (nextMode !== theme) {
      setTheme(nextMode)
      writeStorage(THEME_KEY, nextMode)
    }
  }

  function chooseDarkPalette(value: DarkPalette) {
    const nextMode: ThemeMode = !resolvedDark ? 'dark' : theme
    applyAppearance(nextMode, lightPalette, value)
    setDarkPalette(value)
    writeStorage(DARK_PALETTE_KEY, value)
    if (nextMode !== theme) {
      setTheme(nextMode)
      writeStorage(THEME_KEY, nextMode)
    }
  }

  const resolvedDark = theme === 'dark' || (theme === 'system' && systemDark)
  return { theme, lightPalette, darkPalette, resolvedDark, choose, chooseLightPalette, chooseDarkPalette }
}

export function ThemeControl({
  theme, lightPalette, darkPalette, resolvedDark, choose, chooseLightPalette, chooseDarkPalette,
}: ReturnType<typeof useTheme>) {
  const [open, setOpen] = useState(false)
  const Icon = MODES.find(({ value }) => value === theme)?.icon ?? Monitor
  return <>
    <button type="button" className="icon-button" title="外观设置" aria-label="外观设置" aria-haspopup="dialog"
      onClick={() => setOpen(true)}><Icon size={18} /></button>
    {open ? <Modal title="外观设置" onClose={() => setOpen(false)}>
      <div className="theme-panel">
        <fieldset className="theme-modes">
          <legend className="theme-section-title">显示模式</legend>
          <div className="theme-mode-row">
            {MODES.map(({ value, label, icon: OptionIcon }) => <label key={value} className="theme-mode-option">
              <input type="radio" name="theme-mode" value={value} checked={theme === value} onChange={() => choose(value)} />
              <OptionIcon size={16} /><span>{label}</span>
            </label>)}
          </div>
          {theme === 'system' ? <small className="muted">当前跟随系统：{resolvedDark ? '深色' : '浅色'}（昼夜切换时将自动使用下方对应配色）</small> : null}
        </fieldset>

        <fieldset className="theme-palette-group">
          <legend className="theme-section-title">
            浅色风格{!resolvedDark ? <span className="theme-active-badge">当前生效</span> : null}
          </legend>
          <div className="theme-palette-grid">
            {LIGHT_PALETTES.map((item) => {
              const selected = lightPalette === item.id
              return <button key={item.id} type="button" className={`theme-palette-card${selected ? ' selected' : ''}`}
                aria-pressed={selected} onClick={() => chooseLightPalette(item.id)}>
                <div className="theme-palette-head">
                  <strong>{item.name}</strong>
                  {selected ? <Check size={14} className="theme-palette-check" /> : null}
                </div>
                <small>{item.desc}</small>
                <div className="theme-swatches" aria-hidden="true">
                  {item.swatches.map((hex) => <span key={hex} style={{ backgroundColor: hex }} />)}
                </div>
              </button>
            })}
          </div>
        </fieldset>

        <fieldset className="theme-palette-group">
          <legend className="theme-section-title">
            深色风格{resolvedDark ? <span className="theme-active-badge">当前生效</span> : null}
          </legend>
          <div className="theme-palette-grid">
            {DARK_PALETTES.map((item) => {
              const selected = darkPalette === item.id
              return <button key={item.id} type="button" className={`theme-palette-card${selected ? ' selected' : ''}`}
                aria-pressed={selected} onClick={() => chooseDarkPalette(item.id)}>
                <div className="theme-palette-head">
                  <strong>{item.name}</strong>
                  {selected ? <Check size={14} className="theme-palette-check" /> : null}
                </div>
                <small>{item.desc}</small>
                <div className="theme-swatches" aria-hidden="true">
                  {item.swatches.map((hex) => <span key={hex} style={{ backgroundColor: hex }} />)}
                </div>
              </button>
            })}
          </div>
        </fieldset>
      </div>
    </Modal> : null}
  </>
}
