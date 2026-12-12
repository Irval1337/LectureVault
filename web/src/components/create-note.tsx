import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { ChevronDown, FileText, Folder, Paperclip, Upload, X } from 'lucide-react'
import { erasedUser } from '../data/note-drafts'
import { library, useSession } from '../data/store'
import { ApiError } from '../data/api'
import { slidePolicy, LENGTH_LABELS, type AppState, type JobInput } from '../data/model'
import { ProviderOptions, defaultGeneration, type GenerationOptions } from './providers'
import { CategoryOptions } from './organization'
import { Button } from './ui/button'
import { PageHeading } from './ui/page-heading'
import type { UploadNotice } from './upload-popup'
import { TranscriptionNotice } from './transcription-notice'
import { videoFileError } from '../lib/video-file'

type Draft = { automaticTitle?: string; category?: string; wordGoal?: string; slideLimit?: number | null; courseId: string; title: string; file?: { name: string; size: number }; pdfName?: string; preset: 'lecture' | 'seminar'; length: JobInput['length']; instructions: string; language: 'ru' | 'en' | 'auto' } & GenerationOptions

type UploadResult = { reused: boolean } | { errors: Record<string, string> }
export type GenerationDraft = { video?: File; pdf?: File; settings?: Draft; reuse?: { jobId: string; settings: Draft }; upload?: Promise<UploadResult>; errors?: Record<string, string> }

export function CreateNotePage({ state, createCourse, draftRef, notifyUpload }: {
  state: AppState; createCourse: () => void; draftRef: RefObject<GenerationDraft>; notifyUpload: (notice: UploadNotice) => void
}) {
  const writableCourses = useMemo(() => state.courses.filter(course => course.role !== 'viewer'), [state.courses])
  const [params, setParams] = useSearchParams()
  const fromJob = params.get('fromJob')
  const sourceJob = state.jobs.find(job => job.id === fromJob && job.transcriptAssetId && writableCourses.some(course => course.id === job.courseId))
  const location = useLocation()
  const session = useSession()
  const draftKey = `lecturevault.generation-draft.${session.user?.id}`
  const [draft, setDraft] = useState<Draft>(() => {
    let saved: Partial<Draft> = {}
    if (draftRef.current.settings) saved = draftRef.current.settings
    else {
      try { saved = JSON.parse(localStorage.getItem(draftKey) || '{}') ?? {} } catch { /* use empty draft */ }
    }
    const { video, pdf } = draftRef.current
    if (video) saved = { ...saved, file: { name: video.name, size: video.size } }
    if (pdf) saved = { ...saved, pdfName: pdf.name }
    if (sourceJob) saved = { ...defaultGeneration, courseId: sourceJob.courseId, category: sourceJob.category, title: sourceJob.title,
      preset: sourceJob.preset, length: sourceJob.length, instructions: sourceJob.instructions, language: sourceJob.language,
      slideLimit: sourceJob.slideLimit, wordGoal: sourceJob.targetWords?.toString(), provider: sourceJob.provider ?? defaultGeneration.provider,
      model: sourceJob.model ?? '', effort: sourceJob.effort ?? defaultGeneration.effort }
    if (sourceJob && draftRef.current.reuse?.jobId === sourceJob.id) saved = draftRef.current.reuse.settings
    return { title: '', preset: 'lecture', length: 'medium', instructions: '', language: 'ru', ...defaultGeneration, ...saved, courseId: params.get('course') ?? saved.courseId ?? writableCourses[0]?.id ?? '',
      category: params.has('course') ? params.get('folder') || '' : saved.category }
  })
  const [errors, setErrors] = useState<Record<string, string>>(fromJob ? {} : draftRef.current.errors ?? {})
  const [dragging, setDragging] = useState(false)
  const [pdfDragging, setPdfDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const pdfInput = useRef<HTMLInputElement>(null)
  const [upload, setUpload] = useState(draftRef.current.upload)
  const [canGenerate, setCanGenerate] = useState(false)
  const [providerVersion, refreshProviders] = useState(0)
  useEffect(() => {
    if (!upload) return
    let mounted = true
    void upload.then(result => {
      if (!mounted) return
      setUpload(undefined)
      if ('errors' in result) {
        setErrors(result.errors)
        if (!result.errors.provider) return
      }
      else if (!result.reused) {
        if (fileInput.current) fileInput.current.value = ''
        if (pdfInput.current) pdfInput.current.value = ''
        setDraft(previous => ({ ...previous, file: undefined, pdfName: undefined, title: '', instructions: '',
          ...defaultGeneration, apiBase: undefined, sharedTarget: undefined, priorityAtSelection: undefined }))
      }
      refreshProviders(version => version + 1)
    })
    return () => { mounted = false }
  }, [upload])
  useEffect(() => { if (!fromJob && !draftRef.current.upload) draftRef.current.errors = errors }, [errors, draftRef, fromJob])
  const [settingsUnavailable, setSettingsUnavailable] = useState(false)
  const { video: attachedVideo, pdf: attachedPdf } = draftRef.current
  const missingVideo = !sourceJob && draft.file && !attachedVideo
  const missingPdf = !sourceJob && draft.pdfName && !attachedPdf
  const blocked = !sourceJob && state.transcriptionAllowed === false
  useEffect(() => {
    if (draftRef.current.upload) return
    if (fromJob) {
      draftRef.current.reuse = { jobId: fromJob, settings: draft }
      return
    }
    draftRef.current.settings = draft
    try { if (!session.user || erasedUser(session.user.id)) return; localStorage.setItem(draftKey, JSON.stringify(draft)); setSettingsUnavailable(false) }
    catch { setSettingsUnavailable(true) }
  }, [draft, draftKey, draftRef, fromJob])
  useEffect(() => {
    const courseId = params.get('course')
    const category = params.get('folder') || ''
    if (courseId) {
      setDraft(previous => previous.courseId === courseId && (previous.category || '') === category ? previous : { ...previous, courseId, category })
      setErrors(previous => previous.courseId ? { ...previous, courseId: '' } : previous)
    }
  }, [params])
  const destination = writableCourses.find(course => course.id === draft.courseId)
  const validDestination = !!destination && (!draft.category || destination.folders?.includes(draft.category))
  const change = <K extends keyof Draft>(key: K, value: Draft[K]) => { setDraft(previous => ({ ...previous, [key]: value, ...(key === 'title' ? {automaticTitle: undefined} : {}) })); setErrors(previous => ({ ...previous, [key]: '' })) }
  function chooseFile(file?: File) {
    if (!file || draftRef.current.upload) return
    const error = videoFileError(file)
    if (error) { setErrors(previous => ({ ...previous, source: error })); return }
    draftRef.current.video = file
    const automaticTitle = file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').slice(0,120).replace(/[\uD800-\uDBFF]$/, '')
    setDraft(previous => ({ ...previous, file: { name: file.name, size: file.size },
      ...(!previous.title || previous.title === previous.automaticTitle ? { title: automaticTitle, automaticTitle } : {}) }))
    setErrors(previous => ({ ...previous, source: '', storage: '' }))
  }
  function removeVideo() {
    draftRef.current.video = undefined
    if (fileInput.current) fileInput.current.value = ''
    setDraft(previous => ({ ...previous, file: undefined }))
    setErrors(previous => ({ ...previous, source: '', storage: '' }))
  }
  function choosePdf(file?: File) {
    if (!file || draftRef.current.upload || draftRef.current.pdf) return
    if (!/\.pdf$/i.test(file.name) || !file.size || file.size > 50 * 1024 * 1024) { setErrors(previous => ({ ...previous, pdf: 'Выберите непустую PDF-презентацию размером до 50 МБ.' })); return }
    draftRef.current.pdf = file
    setDraft(previous => ({ ...previous, pdfName: file.name }))
    setErrors(previous => ({ ...previous, pdf: '' }))
  }
  function removePdf() {
    draftRef.current.pdf = undefined
    if (pdfInput.current) pdfInput.current.value = ''
    setDraft(previous => ({ ...previous, pdfName: undefined }))
    setErrors(previous => ({ ...previous, pdf: '' }))
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (draftRef.current.upload || blocked) return
    const next: Record<string, string> = {}
    if (!validDestination) next.courseId = 'Выберите категорию для конспекта.'
    if (draft.wordGoal && (!/^\d+$/.test(draft.wordGoal) || +draft.wordGoal < 100 || +draft.wordGoal > 5000)) next.wordGoal = 'Введите от 100 до 5000 слов.'
    if (errors.pdf) next.pdf = errors.pdf
    if (!canGenerate) next.provider = 'Выберите подключённого провайдера и модель.'
    if (!draft.title.trim()) next.title = 'Введите название конспекта.'
    else if (draft.title.trim().length > 120) next.title = 'Сократите название до 120 символов.'
    const { video, pdf } = sourceJob ? {} : draftRef.current
    if (!sourceJob && !video) next.source = draft.file ? 'Видеофайл недоступен после перезагрузки.' : errors.source || 'Выберите видеофайл для загрузки.'
    if (!sourceJob && draft.pdfName && !pdf) next.pdf = 'Файл презентации недоступен после перезагрузки.'
    setErrors(next)
    if (Object.keys(next).length) {
      const fields: Record<string, string> = { title: '#note-title', courseId: '#note-course', source: '.dropzone, .selected-file button', pdf: '.attach-button, .pdf-chip button', wordGoal: '#note-word-goal', provider: '#generation-provider' }
      const first = Object.keys(fields).find(field => next[field])
      if (first) document.querySelector<HTMLElement>(fields[first])?.focus()
      return
    }
    if (!sourceJob && !video) return
    const name = video?.name ?? draft.title.trim()
    const formUrl = location.pathname + location.search
    let percent = 0
    notifyUpload(video ? { name, status: 'uploading', percent } : { name, status: 'submitting', uploaded: false })
    const request = library.createJob({ courseId: draft.courseId, category: draft.category, title: draft.title.trim(), sourceType: 'file', sourceName: video?.name ?? sourceJob?.sourceName ?? '', sourceSize: video?.size, pdfName: pdf?.name ?? sourceJob?.pdfName, reuseJobId: sourceJob?.id, preset: draft.preset, length: draft.length, instructions: draft.instructions.trim(), targetWords: draft.wordGoal ? Number(draft.wordGoal) : undefined, slideLimit: draft.slideLimit === undefined ? 3 : draft.slideLimit, timestamps: false, mode: 'real', language: draft.language, provider: draft.provider, apiBase: draft.apiBase, sharedTarget: draft.sharedTarget, model: draft.model, effort: draft.effort }, state.transcriptionTarget ?? 'local', video, pdf, video ? value => {
      if (value <= percent) return
      percent = value
      notifyUpload(value < 100 ? { name, status: 'uploading', percent } : { name, status: 'submitting', uploaded: true })
    } : undefined).then(id => {
      if (sourceJob) {
        draftRef.current.upload = undefined
        draftRef.current.reuse = undefined
      }
      else draftRef.current = {}
      try { if (localStorage.getItem(draftKey) === JSON.stringify(draft)) localStorage.removeItem(draftKey) } catch { /* upload is already persisted */ }
      notifyUpload({ name, status: 'queued', jobId: id })
      return { reused: !!sourceJob }
    }, (error: Error) => {
      const field = error instanceof ApiError && ['pdf', 'provider'].includes(error.field ?? '') ? error.field! : 'source'
      const checkQueue = error instanceof ApiError && (error.status === 0 || error.status >= 500)
      const message = checkQueue ? error.message + ' Проверьте очередь перед повторной отправкой.' : error.message
      const errors = { [field]: message, storage: error instanceof ApiError && error.code === 'STORAGE_QUOTA' ? '1' : '' }
      draftRef.current.upload = undefined
      draftRef.current.errors = errors
      notifyUpload({ name, status: 'failed', message, formUrl, checkQueue })
      return { errors }
    })
    draftRef.current.upload = request
    setUpload(request)
  }
  if (fromJob && !sourceJob) return <><PageHeading title="Расшифровка недоступна" /><Button asChild><Link to="/new">Загрузить видео</Link></Button></>
  if (!writableCourses.length) return <><PageHeading title="Новый конспект" description="Сначала создайте категорию." /><Button onClick={createCourse}>Создать категорию</Button></>
  return <>
    <PageHeading title="Новый конспект" />
    {settingsUnavailable && <p role="alert" className="field-error">Настройки формы доступны только до перезагрузки этой вкладки.</p>}
    <form className="note-form" onSubmit={submit} noValidate aria-busy={!!upload}>
      <fieldset className="generation-fields" disabled={!!upload}>
      <div className="generation-basics">
        <div className="field-group"><label className="field-label" htmlFor="note-title">Название</label><input id="note-title" maxLength={120} placeholder="Лекция 1. Введение" value={draft.title} onChange={event => change('title', event.target.value)} aria-invalid={!!errors.title} aria-describedby={errors.title ? 'note-title-error' : undefined} />{errors.title && <p id="note-title-error" className="field-error" role="alert">{errors.title}</p>}</div>
        <div className="field-group"><div className="field-label-row"><label className="field-label" htmlFor="note-course">Сохранить в категорию</label>{!sourceJob && <button type="button" className="inline-action" onClick={createCourse}>Создать категорию</button>}</div><div className="course-select"><Folder size={16} /><select id="note-course" value={validDestination ? draft.courseId + (draft.category ? '/' + draft.category : '') : ''} aria-invalid={!!errors.courseId} aria-describedby={errors.courseId ? 'note-course-error' : undefined} onChange={event => {
          const [course, ...parts] = event.target.value.split('/')
          setParams({course, folder: parts.join('/'), ...(fromJob ? { fromJob } : {})}, {replace:true})
        }}>{!validDestination && <option value="" disabled>Выберите другую категорию</option>}<CategoryOptions courses={sourceJob ? writableCourses.filter(course => course.id === sourceJob.courseId) : writableCourses}/></select><ChevronDown size={14} /></div>{errors.courseId && <p id="note-course-error" className="field-error" role="alert">{errors.courseId}</p>}</div>
      </div>
      {!validDestination && <p role="alert" className="field-error">Прежняя категория недоступна. Выберите новое место, чтобы продолжить.</p>}
      {destination?.workspace === 'shared' && <p className="field-hint">Участники общей категории получат доступ к конспекту и его материалам.</p>}
      <div className="generation-layout">
        <section className="form-section"><div className="form-section-title"><h2>Источник</h2></div>
          {sourceJob ? <div className="selected-file"><FileText size={22}/><span><strong>{sourceJob.title}</strong><small>Готовая расшифровка{sourceJob.pdfName ? ' · ' + sourceJob.pdfName : ''}</small></span></div> : <>
          <TranscriptionNotice transcriptionProvider={state.transcriptionProvider} transcriptionHost={state.transcriptionHost} transcriptionAllowed={state.transcriptionAllowed}/>
          {missingVideo && <p id="missing-video" className="field-hint">Видео «{draft.file?.name}» нужно выбрать заново после перезагрузки.</p>}
          <input hidden type="file" aria-label="Видеофайл" id="video-file" aria-describedby={errors.source ? 'source-error' : undefined} ref={fileInput} accept=".mp4,.mkv,.mov,.webm" onChange={event => chooseFile(event.target.files?.[0])} />
          {attachedVideo ? <div className="selected-file"><FileText size={22} /><span><strong title={attachedVideo.name}>{attachedVideo.name}</strong><small>{attachedVideo.size < 1024 * 1024 ? `${Math.max(1, Math.ceil(attachedVideo.size / 1024))} КБ` : `${(attachedVideo.size / 1024 / 1024).toFixed(1)} МБ`}</small></span><button type="button" className="icon-action" aria-label="Убрать видео" aria-describedby={errors.source ? 'source-error' : undefined} onClick={removeVideo}><X size={16} /></button></div>
            : <button type="button" className={`dropzone ${dragging ? 'dragging' : ''}`} aria-invalid={!!errors.source} aria-describedby={errors.source ? 'source-error' : missingVideo ? 'missing-video' : undefined} onClick={() => fileInput.current?.click()} onDragOver={event => { event.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); const files = Array.from(event.dataTransfer.files)
              const pdfs = files.filter(file => /\.pdf$/i.test(file.name))
              const videos = files.filter(file => !pdfs.includes(file))
              if (videos.length > 1 || pdfs.length + Number(!!attachedPdf) > 1) {
                setErrors(previous => ({ ...previous, source: 'Выберите одно видео и не больше одной презентации.' }))
                return
              }
              if (videos[0]) chooseFile(videos[0])
              if (pdfs[0]) choosePdf(pdfs[0]) }}><span className="upload-icon"><Upload size={22} strokeWidth={1.5} /></span><strong>Выберите видео или перетащите сюда</strong><small>MP4, MKV, MOV, WebM · до 512 МБ · до 3 часов</small></button>}
          {errors.source && <p id="source-error" className="field-error" role="alert">{errors.source}
            {errors.storage && writableCourses.some(course => course.id === draft.courseId && course.role === 'owner') && <> <Link to={'/settings?course=' + draft.courseId + '#storage'} state={{ fromGeneration: true }}>Открыть хранилище</Link></>}
          </p>}
          <p className="field-hint video-retention">После распознавания сохраняется только расшифровка видео.</p>
          {missingPdf && <p id="missing-pdf" className="field-hint">Презентацию «{draft.pdfName}» нужно выбрать заново после перезагрузки. <button type="button" className="inline-action" onClick={removePdf}>Продолжить без PDF</button></p>}
          <input hidden type="file" ref={pdfInput} accept=".pdf" aria-label="PDF-презентация" aria-invalid={!!errors.pdf} aria-describedby={errors.pdf ? 'pdf-error' : undefined} onChange={event => choosePdf(event.target.files?.[0])} />
          <div className={`pdf-drop ${pdfDragging && !attachedPdf ? 'dragging' : ''}`} onDragOver={event => {
            event.preventDefault()
            if (attachedPdf) event.dataTransfer.dropEffect = 'none'
            else setPdfDragging(true)
          }} onDragLeave={() => setPdfDragging(false)} onDrop={event => { event.preventDefault(); setPdfDragging(false); choosePdf(event.dataTransfer.files[0]) }}>
          {attachedPdf ? <div className="pdf-chip"><Paperclip size={15} /><span title={attachedPdf.name}>{attachedPdf.name}</span><button type="button" className="icon-action" aria-label="Убрать PDF" onClick={removePdf}><X size={14} /></button></div>
            : <button type="button" className="attach-button" aria-describedby={errors.pdf ? 'pdf-error' : missingPdf ? 'missing-pdf' : undefined} onClick={() => pdfInput.current?.click()}><Paperclip size={15} />Добавить презентацию<span>Перетащите PDF · до 50 МБ</span></button>}</div>
          </>}
          {sourceJob && errors.source && <p className="field-error" role="alert">{errors.source}</p>}
          {(sourceJob ? sourceJob.pdfName : attachedPdf) && <label className="slide-limit">Иллюстрации в тексте<select value={draft.slideLimit === null ? 'unlimited' : draft.slideLimit ?? 3} onChange={e => change('slideLimit', e.target.value === 'unlimited' ? null : Number(e.target.value))}>
            {[3,6,...(draft.slideLimit === 12 || draft.slideLimit === 24 ? [draft.slideLimit] : [])].map(n => <option key={n} value={n}>{slidePolicy(n)}</option>)}
            <option value="unlimited">{slidePolicy(null)}</option><option value="0">{slidePolicy(0)}</option></select><small className="field-hint">Лимит влияет только на иллюстрации в конспекте. Модель с поддержкой изображений может анализировать все страницы PDF.</small></label>}
          {errors.pdf && <div><p id="pdf-error" className="field-error" role="alert">{errors.pdf}</p>{!draft.pdfName && <button type="button" className="inline-action" onClick={() => { if (pdfInput.current) pdfInput.current.value = ''; setErrors(previous => ({ ...previous, pdf: '' })) }}>Продолжить без PDF</button>}</div>}
        </section>
        <section className="form-section"><div className="form-section-title"><h2>Конспект</h2></div>
          <fieldset className="preset-field"><legend className="field-label">Формат материала</legend><div className="length-options preset-options">{(['lecture', 'seminar'] as const).map(preset => <button type="button" key={preset} aria-pressed={draft.preset === preset} onClick={() => change('preset', preset)}>{preset === 'lecture' ? 'Лекция' : 'Семинар'}</button>)}</div></fieldset>
          <fieldset><legend className="field-label">Объём</legend><div className="length-options">{(['short', 'medium', 'detailed'] as const).map(length => <button key={length} type="button" aria-pressed={!draft.wordGoal && draft.length === length} onClick={() => { change('wordGoal', ''); change('length', length) }}>{LENGTH_LABELS[length]}</button>)}</div></fieldset>
          <label className="word-limit">Ориентир в словах<input id="note-word-goal" type="number" min={100} max={5000} placeholder="По выбранному объёму" value={draft.wordGoal ?? ''} onChange={e => change('wordGoal', e.target.value)} aria-invalid={!!errors.wordGoal} aria-describedby={errors.wordGoal ? 'word-goal-error' : undefined} /></label>{errors.wordGoal && <p id="word-goal-error" className="field-error" role="alert">{errors.wordGoal}</p>}
          <p className="field-hint">{draft.provider === 'shared' ? 'Одно задание расходует одну бесплатную попытку, даже если конспект создаётся по частям.' : 'При превышении лимита модели длинный материал может обрабатываться по частям. Дополнительные запросы могут оплачиваться отдельно.'}</p>
          {!sourceJob && <div className="field-group"><label className="field-label" htmlFor="transcript-language">Язык речи</label><select id="transcript-language" value={draft.language} onChange={event => change('language', event.target.value as Draft['language'])}><option value="ru">Русский</option><option value="en">English</option><option value="auto">Определить автоматически</option></select></div>}
        </section>
      </div>
      <div className="generation-layout generation-output">
        <section className="form-section generation-models">
          <div className="form-section-title"><h2>Генерация</h2></div>
          <ProviderOptions key={providerVersion} value={draft} onAvailabilityChange={setCanGenerate}
            onRefresh={() => {
              refreshProviders(version => version + 1)
              setErrors(previous => ({ ...previous, provider: '' }))
            }}
            onChange={changes => {
              setDraft(previous => ({ ...previous, ...changes }))
              setErrors(previous => ({ ...previous, provider: '' }))
            }} />
          {errors.provider && <p className="field-error" role="alert">{errors.provider}</p>}
        </section>
      <div className="generation-instructions"><label className="field-label" htmlFor="instructions">Инструкции к конспекту <span>необязательно</span></label><textarea id="instructions" maxLength={4000} rows={3} placeholder="Какие темы и примеры нужно сохранить?" value={draft.instructions} onChange={event => change('instructions', event.target.value)} /></div>
      </div><div className="form-submit"><Button type="submit" disabled={blocked || (draft.provider === 'shared' && !canGenerate)}>Создать конспект</Button></div>
      </fieldset>
    </form>
  </>
}
