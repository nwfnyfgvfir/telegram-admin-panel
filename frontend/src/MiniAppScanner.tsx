import { useEffect, useRef, useState } from 'react'
import { Camera } from 'lucide-react'
import { errorText } from './api'
import { Err } from './ui'

async function scanImage(source: CanvasImageSource, width: number, height: number) {
  if (!width || !height) return null
  const scale = Math.min(1, 1100 / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('无法读取此设备的图像。')
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
  const { default: jsQR } = await import('jsqr')
  return jsQR(data, canvas.width, canvas.height)?.data ?? null
}

export function MiniAppScanner({ label, onResult, onClose }: {
  label: string; onResult: (code: string) => void; onClose: () => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const live = useRef(false)
  const [camera, setCamera] = useState<MediaStream | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    const element = video.current
    if (!camera || !element) return
    let active = true
    let timer = 0
    element.srcObject = camera
    async function sample() {
      if (!active || !element) return
      try {
        const found = await scanImage(element, element.videoWidth, element.videoHeight)
        if (!active) return
        if (found) { setCode(found); setCamera(null); return }
        timer = window.setTimeout(() => void sample(), 320)
      } catch (failure) { if (active) { setError(errorText(failure)); setCamera(null) } }
    }
    void element.play().then(sample).catch((failure: unknown) => {
      if (active) { setError(errorText(failure)); setCamera(null) }
    })
    return () => { active = false; window.clearTimeout(timer); camera.getTracks().forEach((track) => track.stop()) }
  }, [camera])

  async function enableCamera() {
    setBusy(true); setError(''); setCode('')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 960 } }, audio: false })
      if (live.current) setCamera(stream)
      else stream.getTracks().forEach((track) => track.stop())
    } catch (failure) { if (live.current) setError(errorText(failure)) }
    finally { if (live.current) setBusy(false) }
  }

  async function readFile(file: File) {
    setBusy(true); setError(''); setCode(''); setCamera(null)
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('二维码图片最大支持 16 MB。')
      const image = await createImageBitmap(file)
      try {
        const found = await scanImage(image, image.width, image.height)
        if (!found) throw new Error('没有在图片中找到二维码。')
        if (live.current) setCode(found)
      } finally { image.close() }
    } catch (failure) { if (live.current) setError(errorText(failure)) }
    finally { if (live.current) setBusy(false) }
  }

  function share() {
    if (new TextEncoder().encode(code).length > 4096) { setError('二维码文本超过 4096 字节。'); return }
    onResult(code)
    setCode('')
  }

  return <section className="confirm-box mini-scanner" aria-label="小程序扫描二维码">
    <p><strong>扫描二维码</strong>{label ? <><br />{label}</> : null}</p>
    {camera ? <video ref={video} className="scanner-camera" autoPlay playsInline muted aria-label="本地摄像头预览" /> : null}
    {camera ? <button className="button secondary compact" onClick={() => setCamera(null)}>停止摄像头</button>
      : typeof navigator.mediaDevices?.getUserMedia === 'function' ? <button className="button secondary compact" disabled={busy} onClick={() => void enableCamera()}><Camera size={16} />使用摄像头</button> : null}
    <label className="form-label">选择二维码图片<input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy}
      onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void readFile(file) }} /></label>
    {code ? <div className="scanner-result"><label className="form-label">识别到的文本<textarea value={code} readOnly rows={2} /></label>
      <button className="button primary compact" onClick={share}>分享扫码结果</button></div> : null}
    <Err message={error} />
    <button className="button secondary compact" onClick={onClose}>关闭扫码</button>
  </section>
}
