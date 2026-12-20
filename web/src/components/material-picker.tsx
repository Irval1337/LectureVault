import { useEffect, useRef, useState, type DragEvent } from 'react'
import { FileAudio, FileText, FileVideo, Paperclip, Upload, X } from 'lucide-react'
import type { SourceKind } from '../data/model'
import { accept, attachFiles, fileError, type Materials } from '../lib/source-file'
import { TranscriptionNotice } from './transcription-notice'

const exampleUrl = '/examples/hash-tables.pdf'
const exampleName = 'Хеш-таблицы и разрешение коллизий.pdf'
const labels = { video: 'Видео', audio: 'Аудио', pdf: 'PDF', text: 'Текст' }
const fileLabels = { video: 'Видеофайл', audio: 'Аудиофайл', text: 'Текстовый файл' }

type Props = {
  value: Materials
  blocked: boolean
  busy: boolean
  errors: Record<string, string>
  onError: (error: Record<string, string>) => void
  onChange: (materials: Materials) => void
  onLoading: (loading: boolean) => void
}

export function MaterialPicker({ value, blocked, busy, errors, onError, onChange, onLoading }: Props) {
  const { kind, source, text, pdf, missingPdf, missingSource, missingText, example } = value
  const [dragging, setDragging] = useState<'main' | 'pdf'>()
  const fileInput = useRef<HTMLInputElement>(null)
  const pdfInput = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController>(null)
  useEffect(() => () => request.current?.abort(), [])
  const primary = source || text || missingSource || missingText
  const canTry = !primary && !pdf && (!missingPdf || example)
  const FileIcon = kind === 'audio' ? FileAudio : kind === 'video' ? FileVideo : FileText

  function chooseKind(next: SourceKind) {
    if (next === kind || busy) return
    if (text && !window.confirm('Убрать введённый текст и сменить источник?')) return
    onChange({ kind: next, pdf, missingPdf, example })
  }
  function chooseFiles(files: File[], pdfOnly = false) {
    if (busy || !files.length) return
    if (pdfOnly) {
      if (pdf) return
      const message = files.length === 1 ? fileError(files[0], 'pdf') : 'Выберите одну презентацию.'
      if (message) { onError({ pdf: message }); return }
    }
    const result = attachFiles(value, files)
    if ('materials' in result) onChange(result.materials)
    else onError(result)
  }
  function dropArea(target: 'main' | 'pdf') {
    return {
      onDragOver(event: DragEvent) { event.preventDefault(); if (!busy) setDragging(target) },
      onDragLeave() { setDragging(undefined) },
      onDrop(event: DragEvent) {
        setDragging(undefined)
        if (target === 'main' && kind === 'text' && !event.dataTransfer.files.length) return
        event.preventDefault()
        chooseFiles(Array.from(event.dataTransfer.files), target === 'pdf')
      },
    }
  }
  function removeSource() {
    onChange({ kind: pdf ? 'pdf' : kind, pdf, missingPdf, example })
  }
  function removePdf() {
    onChange({ ...value, pdf: undefined, missingPdf: undefined, example: false })
  }
  async function tryExample() {
    if (!canTry || busy || request.current) return
    const controller = new AbortController()
    request.current = controller
    onLoading(true)
    try {
      const response = await fetch(exampleUrl, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })
      if (!response.ok) throw new Error()
      const data = await response.blob()
      if (data.size > 1024 * 1024 || await data.slice(0, 5).text() !== '%PDF-') throw new Error()
      if (!controller.signal.aborted) onChange({ kind: 'pdf', pdf: new File([data], exampleName, { type: 'application/pdf', lastModified: 0 }), example: true })
    } catch {
      if (!controller.signal.aborted) onError({ source: 'Не удалось загрузить пример. Попробуйте ещё раз или добавьте свой файл.' })
    } finally {
      request.current = null
      if (!controller.signal.aborted) onLoading(false)
    }
  }

  return <>
    <div className="form-section-title source-heading"><h2>Источник</h2>
      {canTry && <button type="button" className="inline-action" onClick={() => void tryExample()}>{request.current ? 'Загружаем пример…' : 'Попробовать на примере'}</button>}
    </div>
    {!source && <div role="group" aria-label="Основной материал" className="length-options source-options">
      {(Object.keys(labels) as SourceKind[]).map(key => <button key={key} type="button" aria-pressed={kind === key} onClick={() => chooseKind(key)}>{labels[key]}</button>)}
    </div>}
    {blocked && <TranscriptionNotice/>}
    {missingSource && <p id="missing-source" className="field-hint">Файл «{missingSource}» нужно выбрать заново после перезагрузки. <button type="button" className="inline-action" onClick={removeSource}>Убрать файл</button></p>}
    {kind !== 'pdf' && <input hidden type="file" key={kind} aria-label={fileLabels[kind]} id={kind + '-file'} ref={fileInput} accept={accept[kind]} onChange={event => {
      chooseFiles(Array.from(event.target.files ?? [])); event.target.value = ''
    }}/>}
    {source ? <div className="selected-file"><FileIcon size={22} /><span><strong title={source.name}>{source.name}</strong>
      <small>{labels[kind]} · {source.size < 1024 * 1024 ? `${Math.max(1, Math.ceil(source.size / 1024))} КБ` : `${(source.size / 1024 / 1024).toFixed(1)} МБ`}</small></span>
      <button type="button" className="icon-action" aria-label={'Убрать ' + labels[kind].toLowerCase()} aria-describedby={errors.source ? 'source-error' : undefined} onClick={removeSource}><X size={16}/></button></div>
      : kind === 'text' ? <div className="source-text" {...dropArea('main')}>
        <div className="field-label-row"><label className="field-label" htmlFor="source-text">Исходный текст</label>
          {!text && <button type="button" className="inline-action" onClick={() => fileInput.current?.click()}>Загрузить TXT</button>}
        </div>
        {missingText && <p className="field-hint">После перезагрузки вставьте текст заново.</p>}
        <textarea id="source-text" rows={5} spellCheck={false} placeholder="Вставьте записи, статью или готовую расшифровку" value={text ?? ''}
          aria-invalid={!!errors.source} aria-describedby={errors.source ? 'source-error' : 'text-hint'} onChange={event => onChange({ ...value, missingText: false, missingSource: undefined, text: event.target.value, editedAt: Date.now() })}/>
        <p className="field-hint" id="text-hint">До 1 000 000 символов · TXT в UTF-8. До отправки текст хранится только в этой вкладке.</p>
      </div> : kind !== 'pdf' && <button type="button" className={`dropzone ${dragging === 'main' ? 'dragging' : ''}`} aria-invalid={!!errors.source}
        aria-describedby={errors.source ? 'source-error' : missingSource ? 'missing-source' : undefined} onClick={() => fileInput.current?.click()} {...dropArea('main')}>
        <span className="upload-icon"><Upload size={22} strokeWidth={1.5}/></span>
        <strong>Выберите {kind === 'video' ? 'видео' : 'аудио'} или перетащите сюда</strong>
        <small>{kind === 'video' ? 'MP4, MKV, MOV, WebM' : 'MP3, WAV, M4A, OGG, FLAC'} · до 512 МБ · до 3 часов</small>
      </button>}
    {missingPdf && <p id="missing-pdf" className="field-hint">Презентацию «{missingPdf}» нужно выбрать заново после перезагрузки. <button type="button" className="inline-action" onClick={removePdf}>Продолжить без PDF</button></p>}
    <input hidden type="file" ref={pdfInput} accept={accept.pdf} aria-label="PDF-презентация" onChange={event => {
      chooseFiles(Array.from(event.target.files ?? []), true); event.target.value = ''
    }}/>
    <div className={`pdf-drop ${dragging === 'pdf' && !pdf ? 'dragging' : ''}`} {...dropArea('pdf')}>
      {pdf ? <div className="pdf-chip"><Paperclip size={15}/><span title={pdf.name}>{pdf.name}</span><button type="button" className="icon-action" aria-label="Убрать PDF" onClick={removePdf}><X size={14}/></button></div>
        : <button type="button" className={kind === 'pdf' ? 'dropzone' : 'attach-button'} aria-describedby={errors.pdf ? 'pdf-error' : missingPdf ? 'missing-pdf' : undefined} onClick={() => pdfInput.current?.click()}>
          {kind === 'pdf' ? <><span className="upload-icon"><Upload size={22} strokeWidth={1.5}/></span><strong>Добавить презентацию</strong><small>Перетащите PDF · до 50 МБ</small></>
            : <><Paperclip size={15}/>Добавить презентацию<span>Перетащите PDF · до 50 МБ</span></>}
        </button>}
    </div>
    {example && pdf && <p className="field-hint" role="status"><a className="inline-action" href={exampleUrl} target="_blank" rel="noopener noreferrer">Открыть пример · 5 слайдов</a><br/>Генерация начнётся только после нажатия «Создать конспект». Она расходует лимит выбранной модели и может быть платной.</p>}
    {errors.pdf && <div><p id="pdf-error" className="field-error" role="alert">{errors.pdf}</p>{!missingPdf && !pdf && kind !== 'pdf' && <button type="button" className="inline-action" onClick={removePdf}>Продолжить без PDF</button>}</div>}
  </>
}
