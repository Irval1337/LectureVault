import { useEffect, useRef, useState } from 'react'
import { ArrowLeftRight, Clock3, Download, HardDrive, LoaderCircle, Plus, RotateCcw, Settings2, Upload } from 'lucide-react'
import { Link } from 'react-router-dom'
import { ApiError } from '../data/api'
import { isRecording, reuseMaterialsUrl, savedSourceKind, type Job, type Transcription } from '../data/model'
import { library } from '../data/store'
import { accept, fileError } from '../lib/source-file'
import { Button } from './ui/button'
import { ErrorNotice } from './ui/error-notice'
import { trackUpload, type UploadNotice } from './upload-popup'
import { SpeechRecipient, TranscriptionNotice } from './transcription-notice'

export type RetryUploads = { uploading: boolean; notifyUpload: (notice: UploadNotice) => void }
type Props = RetryUploads & { job: Job; state: Transcription; ownsJob: boolean; canWrite: boolean }

const connectionErrors = new Set([
  'SHARED_LIMIT', 'SHARED_UNAVAILABLE', 'PROVIDER_AUTH_REQUIRED', 'API_KEY_REQUIRED', 'API_QUOTA',
  'API_CHANGED', 'INVALID_MODEL', 'OPENAI_KEY', 'OPENAI_ACCESS', 'OPENAI_LIMIT', 'CODEX_ERROR', 'CLAUDE_ERROR',
])

function failureMessage(code?: string, message?: string) {
  switch (code) {
    case 'STT_TIMEOUT': return message?.replace('Истекло время ожидания сервиса распознавания.', 'Сервис распознавания не ответил вовремя.') || 'Сервис распознавания не ответил вовремя.'
    case 'API_TIMEOUT': return 'Модель не ответила вовремя.'
    case 'SHARED_LIMIT': return 'Лимит бесплатной модели исчерпан.'
    case 'SHARED_UNAVAILABLE': return 'Бесплатная модель временно недоступна.'
    case 'NOTE_QUOTA_RESULT': return 'Конспект готов, но в папке не хватает места.'
    default: return message?.trim() || 'Не удалось выполнить задание.'
  }
}

export function JobFailure({ job, state, ownsJob, canWrite, uploading, notifyUpload }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error>()
  const input = useRef<HTMLInputElement>(null)
  const pending = job.errorCode === 'NOTE_QUOTA_RESULT'
  const canManage = ownsJob && canWrite
  const canRetry = canManage && !pending && (job.canRetry || job.retryNeedsVideo)
    && job.errorCode !== 'API_CHANGED' && job.errorCode !== 'INVALID_MODEL'
  const until = canRetry ? job.videoExpiresAt : undefined
  const [expired, setExpired] = useState(() => !!until && until <= Date.now())
  useEffect(() => {
    setExpired(!!until && until <= Date.now())
    if (!until) return
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, until - Date.now()))
    return () => window.clearTimeout(timer)
  }, [until])
  const needsVideo = job.retryNeedsVideo || expired
  const recording = job.sourceKind === 'audio' ? 'audio' : 'video'
  const saved = savedSourceKind(job)
  const transcribes = needsVideo || (job.mode === 'real' && isRecording(job) && !job.transcriptAssetId)
  const blocked = canRetry && transcribes && state.transcriptionAllowed === false
  const code = error ? (error instanceof ApiError ? error.code : undefined) : job.errorCode
  const connections = canManage && connectionErrors.has(code ?? job.errorCode ?? '')
  const switchModel = canManage && !!saved && (connections || code === 'IMAGE_MODEL_REQUIRED' || code === 'NO_MATERIAL')
  const timeout = code === 'STT_TIMEOUT' || code === 'API_TIMEOUT'

  async function recover(file?: File) {
    if (busy || blocked || (needsVideo && !file) || (file && uploading)) return
    const invalid = file && fileError(file, recording)
    if (invalid) { setError(new Error(invalid)); return }
    setBusy(true); setError(undefined)
    try {
      if (pending) await library.saveResult(job.id)
      else await library.retry(job, state.transcriptionTarget ?? 'local', file, file && trackUpload(job.title, notifyUpload))
      if (file) notifyUpload({ name: job.title, status: 'queued', jobId: job.id })
    } catch (error) {
      if (file) notifyUpload({ name: job.title, status: 'failed', message: (error as Error).message, formUrl: '/queue?job=' + job.id })
      else setError(error as Error)
      if (error instanceof ApiError && (error.status === 409 || error.status === 410)) void library.tick()
    } finally { setBusy(false) }
  }

  const detail = <>
    {blocked && code !== 'STT_FORBIDDEN' && code !== 'STT_DISABLED' && <TranscriptionNotice/>}
    {canRetry && transcribes && !blocked && <SpeechRecipient host={state.transcriptionHost}/>}
    {!blocked && !!until && !needsVideo && <small>{recording === 'audio' ? 'Аудио' : 'Видео'} доступно до <time dateTime={new Date(until).toISOString()}>
      {new Date(until).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
    </time></small>}
    {pending && <small>{canManage ? 'Результат хранится 24 часа.' : 'Автор задания может сохранить результат в течение суток.'}</small>}
    {connections && <Link className="job-connections" to="/settings#connections"><Settings2 size={14}/>Настроить подключения</Link>}
  </>
  return <ErrorNotice className="job-retry" icon={pending ? HardDrive : timeout ? Clock3 : undefined}
    message={failureMessage(code, error?.message ?? job.error)} detail={detail} announce={!!error}>
    {pending && canManage && <>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void recover()}>
        {busy && <LoaderCircle className="spin" size={14}/>}Сохранить
      </Button>
      <Button asChild size="sm" variant="ghost"><a href={'/api/jobs/' + job.id + '/result.md'} download><Download size={14}/>Скачать Markdown</a></Button>
    </>}
    {switchModel && <Button asChild size="sm" variant="outline">
      <Link to={reuseMaterialsUrl(job)}><ArrowLeftRight size={14}/>Выбрать модель</Link>
    </Button>}
    {canRetry && !blocked && <>
      {!needsVideo && <Button size="sm" variant={switchModel ? 'ghost' : 'outline'} disabled={busy || (uploading && !!until)} onClick={() => void recover()}>
        {busy ? <LoaderCircle className="spin" size={14}/> : <RotateCcw size={14}/>}Повторить
      </Button>}
      {(needsVideo || !!until) && <>
        <input hidden ref={input} type="file" accept={accept[recording]} aria-label={recording === 'audio' ? 'Исходное аудио для повтора' : 'Исходное видео для повтора'} onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void recover(file)
        }}/>
        <Button size="sm" variant={needsVideo ? 'outline' : 'ghost'} disabled={busy || uploading} onClick={() => input.current?.click()}>
          <Upload size={14}/>{needsVideo ? 'Загрузить заново' : recording === 'audio' ? 'Заменить аудио' : 'Заменить видео'}
        </Button>
      </>}
    </>}
    {!pending && !switchModel && canWrite && saved && <Button asChild size="sm" variant={canRetry ? 'ghost' : 'outline'}>
      <Link to={reuseMaterialsUrl(job)}><Plus size={14}/>{saved === 'pdf' && job.sourceKind !== 'pdf' ? 'Создать по PDF' : 'Новый конспект'}</Link>
    </Button>}
    {!pending && canManage && !canRetry && !saved && job.mode === 'real' && <Button asChild size="sm" variant="outline">
      <Link to={'/new?course=' + job.courseId + (job.category ? '&folder=' + encodeURIComponent(job.category) : '')}>Новое задание</Link>
    </Button>}
  </ErrorNotice>
}
