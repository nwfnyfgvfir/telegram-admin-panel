/**
 * Offline Telegram-style incoming message chime using Web Audio API.
 * Unlocks AudioContext on the first user interaction to satisfy browser autoplay rules.
 */

type AudioContextConstructor = typeof AudioContext

let audioContext: AudioContext | null = null
let unlockRegistered = false
let lastPlayedAt = 0

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = (window.AudioContext || (window as unknown as { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext)
  if (!Ctor) return null
  if (!audioContext) {
    try { audioContext = new Ctor() }
    catch { return null }
  }
  return audioContext
}

export function registerAudioUnlock(): void {
  if (unlockRegistered || typeof window === 'undefined') return
  unlockRegistered = true
  const unlock = () => {
    const ctx = getAudioContext()
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined)
    }
    if (ctx && ctx.state === 'running') {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('keydown', unlock)
    }
  }
  window.addEventListener('pointerdown', unlock, { passive: true })
  window.addEventListener('keydown', unlock, { passive: true })
}

function scheduleTone(ctx: AudioContext, start: number, freqStart: number, freqEnd: number, duration: number, peakGain: number) {
  const osc = ctx.createOscillator()
  const harmonic = ctx.createOscillator()
  const gain = ctx.createGain()
  const harmonicGain = ctx.createGain()

  osc.type = 'sine'
  osc.frequency.setValueAtTime(freqStart, start)
  osc.frequency.exponentialRampToValueAtTime(freqEnd, start + Math.min(0.035, duration * 0.45))

  harmonic.type = 'triangle'
  harmonic.frequency.setValueAtTime(freqStart * 2, start)
  harmonic.frequency.exponentialRampToValueAtTime(freqEnd * 2, start + Math.min(0.035, duration * 0.45))

  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.linearRampToValueAtTime(peakGain, start + 0.008)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)

  harmonicGain.gain.setValueAtTime(0.0001, start)
  harmonicGain.gain.linearRampToValueAtTime(peakGain * 0.16, start + 0.006)
  harmonicGain.gain.exponentialRampToValueAtTime(0.0001, start + duration * 0.7)

  osc.connect(gain)
  harmonic.connect(harmonicGain)
  gain.connect(ctx.destination)
  harmonicGain.connect(ctx.destination)

  osc.start(start)
  harmonic.start(start)
  osc.stop(start + duration + 0.01)
  harmonic.stop(start + duration + 0.01)
}

export const SOUND_SETTING = 'telegram-panel-notification-sound'
export const DND_SETTING = 'telegram-panel-dnd'

export function readBoolFlag(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key)
    if (value === '1') return true
    if (value === '0') return false
  } catch { /* Ignore storage errors. */ }
  return fallback
}

export function writeBoolFlag(key: string, enabled: boolean): void {
  try { localStorage.setItem(key, enabled ? '1' : '0') }
  catch { /* Keep preference in memory. */ }
}

export function isSoundAllowed(): boolean {
  return !readBoolFlag(DND_SETTING, false) && readBoolFlag(SOUND_SETTING, true)
}

export function playMessageSound(force = false): void {
  const nowMs = Date.now()
  if (!force && nowMs - lastPlayedAt < 900) return
  const ctx = getAudioContext()
  if (!ctx) return
  const play = () => {
    lastPlayedAt = Date.now()
    const t = ctx.currentTime + 0.005
    // Soft two-note upward pop reminiscent of Telegram's classic incoming chime
    scheduleTone(ctx, t, 659.25, 739.99, 0.095, 0.14)
    scheduleTone(ctx, t + 0.062, 880.0, 987.77, 0.165, 0.16)
  }
  if (ctx.state === 'suspended') {
    void ctx.resume().then(play).catch(() => undefined)
  } else if (ctx.state === 'running') {
    play()
  }
}
