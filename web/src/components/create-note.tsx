import { useEffect, useMemo, useState, type FormEvent, type RefObject } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { ChevronDown, FileText, Folder } from 'lucide-react'
import { erasedUser } from '../data/note-drafts'
import { library, useSession } from '../data/store'
import { ApiError } from '../data/api'
import { slidePolicy, savedSourceKind, LENGTH_LABELS, type AppState, type JobInput } from '../data/model'
import { ProviderOptions, defaultGeneration, type GenerationOptions } from './providers'
import { CategoryOptions } from './organization'
import { Button } from './ui/button'
import { PageHeading } from './ui/page-heading'
import { trackUpload, type UploadNotice } from './upload-popup'
import { MaterialPicker } from './material-picker'
import { materialErrors, materialMetadata, sourceFile, sourceTitle, type Materials } from '../lib/source-file'

type Draft = {
  materials: Materials; automaticTitle?: string; category?: string; wordGoal?: string; slideLimit?: number | null
  courseId: string; title: string; preset: 'lecture' | 'seminar'; length: JobInput['length']; instructions: string; language: 'ru' | 'en' | 'auto'
} & GenerationOptions

function serializeDraft(draft: Draft) {
  return JSON.stringify({ ...draft, materials: materialMetadata(draft.materials) })
}

function restoreDraft(key: string): Partial<Draft> {
  try {
    const { file, pdfName, ...saved } = JSON.parse(localStorage.getItem(key) || '{}')
    // Upgrade an older video draft without mistaking names for actual attachments.
    saved.materials = saved.materials ? materialMetadata(saved.materials) : { kind: 'video', missingSource: file?.name, missingPdf: pdfName }
    return saved
  } catch { return {} }
}

type UploadResult = { reused: boolean } | { errors: Record<string, string> }
export type GenerationDraft = { settings?: Draft; reuse?: { jobId: string; settings: Draft }; upload?: Promise<UploadResult>; errors?: Record<string, string> }

export function CreateNotePage({ state, createCourse, draftRef, notifyUpload, uploading }: {
  state: AppState; uploading: boolean; createCourse: () => void; draftRef: RefObject<GenerationDraft>; notifyUpload: (notice: UploadNotice) => void
}) {
  const writableCourses = useMemo(() => state.courses.filter(course => course.role !== 'viewer'), [state.courses])
  const [params, setParams] = useSearchParams()
  const fromJob = params.get('fromJob')
  const sourceJob = state.jobs.find(job => job.id === fromJob && savedSourceKind(job) && writableCourses.some(course => course.id === job.courseId))
  const location = useLocation()
  const session = useSession()
  const draftKey = `lecturevault.generation-draft.${session.user?.id}`
  const [draft, setDraft] = useState<Draft>(() => {
    let saved = draftRef.current.settings ?? restoreDraft(draftKey)
    if (sourceJob) saved = { ...defaultGeneration, courseId: sourceJob.courseId, category: sourceJob.category, title: sourceJob.title,
      preset: sourceJob.preset, length: sourceJob.length, instructions: sourceJob.instructions, language: sourceJob.language,
      slideLimit: sourceJob.slideLimit, wordGoal: sourceJob.targetWords?.toString(), provider: sourceJob.provider ?? defaultGeneration.provider,
      model: sourceJob.model ?? '', effort: sourceJob.effort ?? defaultGeneration.effort }
    if (sourceJob && draftRef.current.reuse?.jobId === sourceJob.id) saved = draftRef.current.reuse.settings
    return { materials: { kind: 'video' }, title: '', preset: 'lecture', length: 'medium', instructions: '', language: 'ru', ...defaultGeneration, ...saved, courseId: params.get('course') ?? saved.courseId ?? writableCourses[0]?.id ?? '',
      category: params.has('course') ? params.get('folder') || '' : saved.category }
  })
  const [errors, setErrors] = useState<Record<string, string>>(fromJob ? {} : draftRef.current.errors ?? {})
  const [loadingExample, setLoadingExample] = useState(false)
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
        setDraft(previous => ({ ...previous, materials: { kind: previous.materials.kind }, automaticTitle: undefined, title: '', instructions: '',
          ...defaultGeneration, apiBase: undefined, sharedTarget: undefined, priorityAtSelection: undefined }))
      }
      refreshProviders(version => version + 1)
    })
    return () => { mounted = false }
  }, [upload])
  useEffect(() => { if (!fromJob && !draftRef.current.upload) draftRef.current.errors = errors }, [errors, draftRef, fromJob])
  const [settingsUnavailable, setSettingsUnavailable] = useState(false)
  const { materials } = draft
  const recording = !sourceJob && (materials.kind === 'video' || materials.kind === 'audio')
  const blocked = recording && state.transcriptionAllowed === false
  const busy = !!upload || loadingExample
  useEffect(() => {
    if (draftRef.current.upload) return
    if (fromJob) {
      draftRef.current.reuse = { jobId: fromJob, settings: draft }
      return
    }
    draftRef.current.settings = draft
    try { if (!session.user || erasedUser(session.user.id)) return; localStorage.setItem(draftKey, serializeDraft(draft)); setSettingsUnavailable(false) }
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
  function changeMaterials(next: Materials) {
    if (draftRef.current.upload) return
    const automaticTitle = sourceTitle(next)
    setDraft(previous => ({ ...previous, materials: next,
      ...(!previous.title || previous.title === previous.automaticTitle ? { title: automaticTitle, automaticTitle } : {}) }))
    setErrors(previous => ({ ...previous, source: '', storage: '', pdf: '', title: '' }))
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    if (draftRef.current.upload || busy || blocked || uploading) return
    const next: Record<string, string> = sourceJob ? {} : materialErrors(materials)
    if (!validDestination) next.courseId = 'Выберите категорию для конспекта.'
    if (draft.wordGoal && (!/^\d+$/.test(draft.wordGoal) || +draft.wordGoal < 100 || +draft.wordGoal > 5000)) next.wordGoal = 'Введите от 100 до 5000 слов.'
    if (errors.pdf && !sourceJob) next.pdf = errors.pdf
    if (!canGenerate) next.provider = 'Выберите подключённого провайдера и модель.'
    if (!draft.title.trim()) next.title = 'Введите название конспекта.'
    else if (draft.title.trim().length > 120) next.title = 'Сократите название до 120 символов.'
    setErrors(next)
    if (Object.keys(next).length) {
      const fields: Record<string, string> = { title: '#note-title', courseId: '#note-course', source: '#source-text, .dropzone, .selected-file button', pdf: '.pdf-drop button', wordGoal: '#note-word-goal', provider: '#generation-provider' }
      const first = Object.keys(fields).find(field => next[field])
      if (first) document.querySelector<HTMLElement>(fields[first])?.focus()
      return
    }
    const source = sourceJob ? undefined : sourceFile(materials)
    const pdf = sourceJob ? undefined : materials.pdf
    const main = source ?? pdf
    const name = main?.name ?? draft.title.trim()
    const formUrl = location.pathname + location.search
    const progress = main ? trackUpload(name, notifyUpload) : undefined
    if (!main) notifyUpload({ name, status: 'submitting', uploaded: false })
    const request = library.createJob({
      courseId: draft.courseId, category: draft.category, title: draft.title.trim(), sourceType: 'file',
      sourceKind: sourceJob ? savedSourceKind(sourceJob) : materials.kind, sourceName: main?.name ?? sourceJob?.sourceName ?? '',
      sourceSize: main?.size, pdfName: pdf?.name ?? sourceJob?.pdfName, reuseJobId: sourceJob?.id,
      preset: draft.preset, length: draft.length, instructions: draft.instructions.trim(),
      targetWords: draft.wordGoal ? Number(draft.wordGoal) : undefined, slideLimit: draft.slideLimit ?? null,
      timestamps: false, mode: 'real', language: recording ? draft.language : undefined, provider: draft.provider,
      apiBase: draft.apiBase, sharedTarget: draft.sharedTarget, model: draft.model, effort: draft.effort,
    }, state.transcriptionTarget ?? 'local', source, pdf, progress).then(id => {
      if (sourceJob) {
        draftRef.current.upload = undefined
        draftRef.current.reuse = undefined
      }
      else draftRef.current = {}
      try { if (!sourceJob && localStorage.getItem(draftKey) === serializeDraft(draft)) localStorage.removeItem(draftKey) } catch { /* upload is already persisted */ }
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
  if (fromJob && !sourceJob) return <><PageHeading title="Материалы недоступны" /><Button asChild><Link to="/new">Добавить материалы</Link></Button></>
  if (!writableCourses.length) return <><PageHeading title="Новый конспект" description="Сначала создайте категорию." /><Button onClick={createCourse}>Создать категорию</Button></>
  return <>
    <PageHeading title="Новый конспект" />
    {settingsUnavailable && <p role="alert" className="field-error">Настройки формы доступны только до перезагрузки этой вкладки.</p>}
    <form className="note-form" onSubmit={submit} noValidate aria-busy={busy}>
      <fieldset className="generation-fields" disabled={busy}>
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
        <section className="form-section">
          {sourceJob ? <><div className="form-section-title"><h2>Источник</h2></div>
            <div className="selected-file"><FileText size={22}/><span><strong>{sourceJob.title}</strong>
              <small>{[sourceJob.transcriptAssetId && (sourceJob.sourceKind === 'text' ? 'Исходный текст' : 'Готовая расшифровка'), sourceJob.pdfName].filter(Boolean).join(' · ')}</small>
            </span></div></> : <MaterialPicker value={materials} blocked={blocked} busy={busy} errors={errors} onChange={changeMaterials}
              onError={error => setErrors(previous => ({ ...previous, ...error }))} onLoading={setLoadingExample}/>}
          {errors.source && <p id="source-error" className="field-error" role="alert">{errors.source}
            {errors.storage && writableCourses.some(course => course.id === draft.courseId && course.role === 'owner') && <> <Link to={'/settings?course=' + draft.courseId + '#storage'} state={{ fromGeneration: true }}>Открыть хранилище</Link></>}
          </p>}
          {sourceJob && errors.pdf && <p className="field-error" role="alert">{errors.pdf}</p>}
          {(sourceJob ? sourceJob.pdfName : materials.pdf) && <label className="slide-limit">Иллюстрации в тексте<select value={draft.slideLimit ?? 'unlimited'} onChange={e => change('slideLimit', e.target.value === 'unlimited' ? null : Number(e.target.value))}>
            <option value="unlimited">{slidePolicy(null)}</option>
            {[0, 5, 10].map(n => <option key={n} value={n}>{slidePolicy(n)}</option>)}
            {draft.slideLimit != null && ![0, 5, 10].includes(draft.slideLimit) &&
              <option value={draft.slideLimit}>{slidePolicy(draft.slideLimit)}</option>}
          </select></label>}
          {(sourceJob?.pdfName || materials.pdf) && !materials.example && <p className="field-hint">Для сканов и схем выберите модель с поддержкой изображений.</p>}
        </section>
        <section className="form-section"><div className="form-section-title"><h2>Конспект</h2></div>
          <fieldset className="preset-field"><legend className="field-label">Формат материала</legend><div className="length-options preset-options">{(['lecture', 'seminar'] as const).map(preset => <button type="button" key={preset} aria-pressed={draft.preset === preset} onClick={() => change('preset', preset)}>{preset === 'lecture' ? 'Лекция' : 'Семинар'}</button>)}</div></fieldset>
          <fieldset><legend className="field-label">Объём</legend><div className="length-options">{(['short', 'medium', 'detailed'] as const).map(length => <button key={length} type="button" aria-pressed={!draft.wordGoal && draft.length === length} onClick={() => { change('wordGoal', ''); change('length', length) }}>{LENGTH_LABELS[length]}</button>)}</div></fieldset>
          <label className="word-limit"><span>Ориентир в словах <small>необязательно</small></span><input id="note-word-goal" type="number" min={100} max={5000} placeholder="По выбранному объёму" value={draft.wordGoal ?? ''} onChange={e => change('wordGoal', e.target.value)} aria-invalid={!!errors.wordGoal} aria-describedby={errors.wordGoal ? 'word-goal-error' : undefined} /></label>{errors.wordGoal && <p id="word-goal-error" className="field-error" role="alert">{errors.wordGoal}</p>}
          {recording && <div className="field-group"><label className="field-label" htmlFor="transcript-language">Язык речи</label><select id="transcript-language" value={draft.language} onChange={event => change('language', event.target.value as Draft['language'])}><option value="ru">Русский</option><option value="en">English</option><option value="auto">Определить автоматически</option></select></div>}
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
      </div><div className="form-submit"><Button type="submit" disabled={uploading || blocked || (draft.provider === 'shared' && !canGenerate)}>Создать конспект</Button></div>
      </fieldset>
    </form>
  </>
}
