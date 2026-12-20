export type Workspace = 'personal' | 'shared'
export const PROVIDER_NAMES = { codex: 'Codex', claude: 'Claude Code', openai: 'Свой API', shared: 'Бесплатная модель' } as const
export type ProviderId = keyof typeof PROVIDER_NAMES
export type Course = { folders?: string[]; folderIcons?: Record<string,string>; icon?: string; id: string; title: string; workspace: Workspace; createdAt: number; ownerId?: string; ownerName?: string; role?: 'owner' | 'editor' | 'viewer' }
export type Note = { category?: string; id: string; courseId: string; title: string; markdown: string; createdAt: number; jobId?: string | null; contentLoaded?: boolean; serverRevision?: number; revision?: number; origin?: 'manual' | 'generated'; isMock?: boolean; updatedAt?: number; createdBy?: string | null }
export const canDeleteNote = (course: Course | undefined, note: Note, userId: string | undefined) =>
  course?.role === 'owner' || (course?.role === 'editor' && !!userId && note.createdBy === userId)
export type JobStatus = 'queued' | 'acquiring' | 'transcribing' | 'waiting_generation' | 'preparing' | 'generating' | 'ready' | 'failed' | 'cancelled'
export type SourceKind = 'video' | 'audio' | 'text' | 'pdf'
export type JobInput = { category?: string;
  courseId: string; title: string; sourceKind?: SourceKind; sourceType: 'file' | 'url'; sourceName: string; sourceSize?: number;
  reuseJobId?: string;
  preset: 'lecture' | 'seminar'; length: 'short' | 'medium' | 'detailed'; instructions: string;
  targetWords?: number; slideLimit?: number | null; apiBase?: string; sharedTarget?: string; pdfName?: string; timestamps: boolean; mode?: 'mock' | 'real'; language?: 'ru' | 'en' | 'auto'; sourceAssetId?: string; pdfAssetId?: string; provider?: ProviderId; model?: string; effort?: 'low' | 'medium' | 'high' | 'xhigh'
}
export type RecognitionProgress = {
  percent: number; completed: number; total: number; resumeFrom?: number; etaSeconds?: number
  retryAt?: number; retryNumber?: number; retryLimit?: number; possiblyBilled?: boolean
}
export type Job = JobInput & {
  canRetry?: boolean; videoExpiresAt?: number; retryNeedsVideo?: boolean; transcriptAssetId?: string; effortApplied?: boolean
  fromSaved?: boolean; transcriptReused?: boolean; slidesReused?: boolean; slideTextCondensed?: number; slidesPartial?: boolean
  recognitionPercent?: number; recognition?: RecognitionProgress; stageStartedAt?: number; failedStage?: JobStatus
  id: string; status: JobStatus; createdAt: number; startedAt?: number; completedAt?: number; attempt: number
  createdBy?: string; error?: string; errorCode?: string; noteId?: string
}
// Older jobs have no sourceKind and were always submitted with a video.
export const isRecording = (job: Job) => !job.sourceKind || job.sourceKind === 'video' || job.sourceKind === 'audio'
export const textLabel = (job: Job) => job.sourceKind === 'text' ? 'Исходный текст' : 'Расшифровка'
export function sourceLabel(job: Job) {
  const primary = { video: 'Из видео', audio: 'Из аудио', text: 'По тексту', pdf: 'По презентации' }[job.sourceKind ?? 'video']
  return primary + (job.pdfName && job.sourceKind !== 'pdf' ? ' и PDF' : '')
}
export function savedSourceKind(job: Job): SourceKind | undefined {
  if (['INVALID_PDF', 'PDF_PAGE_LIMIT', 'PDF_TEXT_LIMIT', 'TEXT_MISSING', 'SOURCE_MISSING'].includes(job.errorCode ?? '')) return
  if (job.transcriptAssetId) return job.sourceKind ?? 'video'
  if (job.pdfAssetId) return 'pdf'
}
export function reuseMaterialsUrl(job: Pick<Job, 'id' | 'courseId' | 'category'>) {
  const query = new URLSearchParams({ fromJob: job.id, course: job.courseId })
  if (job.category) query.set('folder', job.category)
  return '/new?' + query
}
export type Transcription = { transcriptionProvider?: 'local' | 'openrouter' | 'openai'; transcriptionHost?: string; transcriptionTarget?: string; transcriptionAllowed?: boolean }
export type AppState = Transcription & { version: 1; courses: Course[]; notes: Note[]; jobs: Job[]; expandedCourses: string[]; readerTheme: 'dark' | 'light' }

export const STORAGE_KEY = 'lecturevault.library.v1'
export const STAGES = [
  { status: 'acquiring', label: 'Подготовка источника', duration: 1800 },
  { status: 'transcribing', label: 'Распознавание речи', duration: 3400 },
  { status: 'preparing', label: 'Подготовка материалов', duration: 2200 },
  { status: 'generating', label: 'Создание конспекта', duration: 4200 },
] as const
export const STATUS_LABELS: Record<JobStatus, string> = {
  queued: 'В очереди', acquiring: 'Подготовка источника', transcribing: 'Распознавание речи', preparing: 'Подготовка материалов',
  waiting_generation: 'Расшифровка готова · ждёт генерации', generating: 'Создание конспекта', ready: 'Готово', failed: 'Ошибка', cancelled: 'Отменено',
}
export const LENGTH_LABELS = { short: 'Кратко', medium: 'Стандартно', detailed: 'Подробно' }
export const initialState = (): AppState => ({ version: 1, courses: [], notes: [], jobs: [], expandedCourses: [], readerTheme: 'dark' })
export const isActive = (job: Job) => STAGES.some(s => s.status === job.status)
export const isQueued = (job: Job) => job.status === 'queued' || job.status === 'waiting_generation'

export function jobSteps(job: Job) {
  const speech = isRecording(job) && !job.fromSaved
  return STAGES.filter(({ status }) => {
    if (status === 'acquiring' || status === 'transcribing') return speech
    if (status === 'preparing') return !speech || job.pdfName || job.failedStage === status || job.status === status
    return true
  }).map(({ status, label }) => {
    if (status === 'preparing') {
      if (job.pdfName || job.sourceKind === 'pdf') return { status, label: 'Чтение презентации' }
      if (job.sourceKind === 'text') return { status, label: 'Подготовка текста' }
      if (job.fromSaved) return { status, label: 'Загрузка расшифровки' }
    }
    return { status, label }
  })
}

export function slidePolicy(limit: number | null | undefined) {
  if (limit === null) return 'Без ограничения'
  if (limit === 0) return 'Без иллюстраций'
  return `До ${limit ?? 6}`
}
