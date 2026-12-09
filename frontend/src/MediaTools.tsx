import { useEffect, useRef, useState } from 'react'
import { Mic, Square } from 'lucide-react'
import { api, errorText } from './api'
import { Err, Modal } from './ui'

type UploadState = { size: number; complete: boolean }
const CHUNK_SIZE = 4 * 1024 * 1024

export async function uploadAttachment(path: string, identity: string, file: File, progress: (value: number) => void) {
  const endpoint = `${path}/uploads/${identity}`
  const headers = { 'X-Filename': encodeURIComponent(file.name) }
  if (!file.size) throw new Error('文件为空')
  let state = await api<UploadState>(endpoint)
  while (!state.complete) {
    const offset = state.size
    if (offset > file.size) throw new Error('续传状态与当前文件不符')
    state = await api<UploadState>(`${endpoint}?offset=${offset}&total=${file.size}`, {
      method: 'PUT', headers, body: file.slice(offset, offset + CHUNK_SIZE),
    })
    if (!state.complete && state.size <= offset) throw new Error('上传未推进，请重试')
    progress(Math.min(100, Math.floor(state.size / file.size * 100)))
  }
}

export function VoiceButton({ disabled, onFile, onError }: {
  disabled: boolean; onFile: (file: File) => void; onError: (message: string) => void
}) {
  const [recording, setRecording] = useState(false)
  const [requesting, setRequesting] = useState(false)
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (recorder.current && recorder.current.state !== 'inactive') recorder.current.stop()
      stream.current?.getTracks().forEach((track) => track.stop())
    }
  }, [])
  async function start() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onError('当前浏览器不支持录音。')
      return
    }
    setRequesting(true)
    try {
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mounted.current) { microphone.getTracks().forEach((track) => track.stop()); return }
      stream.current = microphone
      const mimeType = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/mp4'].find((type) => MediaRecorder.isTypeSupported(type))
      const capture = new MediaRecorder(microphone, mimeType ? { mimeType } : undefined)
      const chunks: Blob[] = []
      capture.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data) }
      capture.onstop = () => {
        microphone.getTracks().forEach((track) => track.stop())
        stream.current = null
        recorder.current = null
        if (!mounted.current) return
        setRecording(false)
        const type = capture.mimeType || 'audio/webm'
        const extension = type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'm4a' : 'webm'
        if (chunks.length) onFile(new File(chunks, `语音消息.${extension}`, { type }))
        else onError('没有录到音频。')
      }
      recorder.current = capture
      capture.start(1000)
      setRecording(true)
    } catch (reason) {
      stream.current?.getTracks().forEach((track) => track.stop())
      stream.current = null
      if (mounted.current) onError(errorText(reason))
    } finally {
      if (mounted.current) setRequesting(false)
    }
  }
  return recording ? <button type="button" className="icon-button voice-active" aria-label="停止录音" title="停止录音"
    onClick={() => { if (recorder.current?.state === 'recording') recorder.current.stop() }}><Square size={16} /></button>
    : <button type="button" className="icon-button" title="录制语音" aria-label="录制语音" disabled={disabled || requesting}
      onClick={() => void start()}><Mic size={17} /></button>
}

export function ImageCrop({ file, onClose, onApply }: { file: File; onClose: () => void; onApply: (file: File) => void }) {
  const [url, setUrl] = useState('')
  const [crop, setCrop] = useState({ top: 0, right: 0, bottom: 0, left: 0 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const object = URL.createObjectURL(file)
    setUrl(object)
    return () => URL.revokeObjectURL(object)
  }, [file])
  async function apply() {
    setBusy(true)
    try {
      const image = await createImageBitmap(file)
      const sx = Math.round(image.width * crop.left / 100)
      const sy = Math.round(image.height * crop.top / 100)
      const width = Math.max(1, Math.round(image.width * (100 - crop.left - crop.right) / 100))
      const height = Math.max(1, Math.round(image.height * (100 - crop.top - crop.bottom) / 100))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) { image.close(); throw new Error('当前浏览器无法裁剪图片') }
      context.drawImage(image, sx, sy, width, height, 0, 0, width, height)
      image.close()
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('生成图片失败')
      onApply(new File([blob], `${file.name.replace(/\.[^.]+$/, '')}-裁剪.png`, { type: 'image/png' }))
    } catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  return <Modal title="裁剪图片" onClose={onClose}>
    {url ? <div className="crop-preview"><img src={url} alt="原始图片" /><span style={{ inset: `${crop.top}% ${crop.right}% ${crop.bottom}% ${crop.left}%` }} /></div> : null}
    <div className="form-two">{Object.entries({ top: '顶部', right: '右侧', bottom: '底部', left: '左侧' }).map(([key, label]) => {
      const side = key as keyof typeof crop
      return <label className="form-label" key={side}>{label}裁掉 {crop[side]}%
        <input type="range" min="0" max="45" value={crop[side]} onChange={(event) => setCrop({ ...crop, [side]: Number(event.target.value) })} />
      </label>
    })}</div>
    <Err message={error} /><div className="modal-actions"><button className="button primary" disabled={busy} onClick={() => void apply()}>应用裁剪</button></div>
  </Modal>
}
