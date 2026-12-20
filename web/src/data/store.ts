import { useSyncExternalStore } from 'react'
import { initialState, STORAGE_KEY, type AppState, type Job, type JobInput, type Note } from './model'
import { api, ApiError, uploadJob } from './api'
import { noteRoute } from '../lib/routes'
import { clearUserMemoryDrafts } from './note-drafts'
import { clearJobSubmission, jobSubmissionId } from './job-submission'

export type User = { id: string; name: string; email: string; verified: boolean }
type Session = { loading: boolean; user: User | null; emailVerification: boolean; supportEmail?: string; error: string }
let session: Session = { loading: true, user: null, emailVerification: true, error: '' }
let state = initialState()
let actionError = ''
let syncError = ''
let writeGeneration = 0
let unsyncedWrites = false
let initialized = false
let refreshing: Promise<void> | undefined
let syncToken = ''
let active = false
for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
  window.addEventListener(event, e => { if (e.isTrusted) active = true }, { passive: true, capture: true })
}
type Snapshot = Omit<AppState, 'expandedCourses' | 'readerTheme'> & {sync: string}
type SyncUpdate = Snapshot | {sync: string; jobs: Job[]} | {
  sync: string; progress: Record<string, number | null>; recognition?: Record<string, Job['recognition']>
}
const noteCache = new Map<string, Note>()
const noteRequests = new Map<string, Promise<Note | undefined>>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach(fn => fn())
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
const notifyAuth = () => { try { localStorage.setItem('lecturevault.auth-event', crypto.randomUUID()) } catch { /* cookie session remains valid */ } }
const preferenceKey = () => `lecturevault.ui.${session.user?.id ?? 'anonymous'}`

function preferences() {
  try { return JSON.parse(localStorage.getItem(preferenceKey()) || '{}') as Pick<AppState, 'expandedCourses' | 'readerTheme'> }
  catch { return {} }
}
function savePreferences() {
  try { localStorage.setItem(preferenceKey(), JSON.stringify({ expandedCourses: state.expandedCourses, readerTheme: state.readerTheme })) }
  catch { actionError = 'Не удалось сохранить настройки интерфейса в браузере.' }
  emit()
}

async function refresh(force = false) {
  if (!session.user) return
  if (refreshing) { await refreshing; if (force) return refresh(); return }
  const requestingUser = session.user.id
  const generation = writeGeneration
  refreshing = (async () => {
    try {
      const headers: Record<string,string> = {}
      headers['X-LectureVault-Sync'] = !force && syncToken ? syncToken : 'start'
      if (active) headers['X-LectureVault-Active'] = '1'
      active = false
      const payload = await api<SyncUpdate>('/state', { headers, signal: AbortSignal.timeout(20000) })
      if (session.user?.id !== requestingUser || generation !== writeGeneration) return
      syncToken = payload.sync ?? ''
      if ('progress' in payload) {
        // A retry or resume can change the message without changing the percentage.
        if (Object.keys(payload.progress).length) {
          let changed = false
          const jobs = state.jobs.map(job => {
            if (!Object.hasOwn(payload.progress, job.id)) return job
            const recognitionPercent = payload.progress[job.id] ?? undefined
            const recognition = payload.recognition?.[job.id]
            if (job.recognitionPercent === recognitionPercent && JSON.stringify(job.recognition) === JSON.stringify(recognition)) return job
            changed = true
            return { ...job, recognitionPercent, recognition }
          })
          if (changed) { state = { ...state, jobs }; emit() }
        }
      } else if (!('notes' in payload)) {
        state = { ...state, jobs: payload.jobs }; emit()
      } else {
        const route = noteRoute(window.location.pathname)
        const notes = payload.notes.map(note => {
          const cached = noteCache.get(note.id)
          const editing = route.editing && route.id === note.id
          if (cached && cached.revision !== note.revision && !editing) noteCache.delete(note.id)
          return cached && (cached.revision === note.revision || editing) ? { ...cached, courseId: note.courseId, category: note.category, serverRevision: note.revision } : note
        })
        const visibleNotes = new Set(notes.map(note => note.id))
        for (const id of noteCache.keys()) if (!visibleNotes.has(id)) noteCache.delete(id)
        // A full local-STT snapshot omits the previous external recipient and target.
        state = { ...payload, notes, expandedCourses: state.expandedCourses, readerTheme: state.readerTheme }; emit()
      }
      unsyncedWrites = false
      if (syncError) { syncError = ''; emit() }
    } catch (error) {
      if (session.user?.id !== requestingUser || generation !== writeGeneration) return
      if (error instanceof ApiError && error.status === 401) {
        auth.clear('Сессия истекла. Войдите снова.')
        return
      }
      syncError = (unsyncedWrites ? 'Изменения сохранены на сервере. ' : '') + 'Не удалось обновить библиотеку. ' + (error as Error).message
      emit()
    }
    finally { refreshing = undefined }
  })()
  return refreshing
}

function syncAfterWrite() {
  // A poll started before the commit may still return the previous snapshot.
  writeGeneration++
  syncToken = ''
  unsyncedWrites = true
  emit()
  return refresh(true)
}

function cacheNote(note: Note) {
  const cached = noteCache.get(note.id)
  if ((cached?.revision ?? 0) > (note.revision ?? 0)) return
  const existing = state.notes.find(item => item.id === note.id)
  const loaded = { ...note, category: note.category ?? existing?.category, contentLoaded: true }
  noteCache.delete(note.id); noteCache.set(note.id, loaded)
  const evicted = noteCache.size > 20 ? noteCache.keys().next().value : undefined
  if (evicted) noteCache.delete(evicted)
  const notes = state.notes.map(item => item.id === note.id ? loaded : item.id === evicted ? { ...item, markdown: '', contentLoaded: false } : item)
  if (!existing) notes.push(loaded)
  state = { ...state, notes }; emit()
}

function resetLibrary() {
  writeGeneration++
  unsyncedWrites = false
  syncToken = ''; syncError = ''; actionError = ''
  noteCache.clear()
  state = initialState()
}

async function changeNote(endpoint: string, method: 'PATCH' | 'POST', body: object) {
  const owner = session.user?.id
  const note = await api<Note>(endpoint, { method, body: JSON.stringify(body) })
  if (session.user?.id !== owner) return note
  cacheNote(note)
  void syncAfterWrite()
  return note
}

// Storage events are not delivered when the first marker write exceeds the browser quota.
const deletionEvents = typeof BroadcastChannel === 'function' ? new BroadcastChannel('lecturevault-account-removal') : undefined

export const auth = {
  subscribe,
  getSnapshot: () => session,
  async initialize(force = false) {
    if (initialized && !force) return
    initialized = true
    session = { ...session, loading: true, error: '' }; emit()
    try {
      const result = await api<{ user: User | null; emailVerification: boolean; supportEmail?: string }>('/auth')
      const ended = session.user && !result.user
      session = { ...result, loading: false, error: ended ? 'Сеанс завершён. Войдите снова.' : '' }
      resetLibrary()
      if (session.user) { state = { ...state, ...preferences() }; await refresh(true) }
    } catch (error) { session = { ...session, loading: false, error: (error as Error).message } }
    emit()
  },
  async login(email: string, password: string) {
    const result = await api<{ user: User }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) })
    await auth.acceptUser(result.user)
  },
  async acceptUser(user: User) {
    session = { ...session, user, loading: false, error: '' }
    resetLibrary(); state = { ...state, ...preferences() }; await refresh(true); emit(); notifyAuth()
  },
  eraseLocalUserData(userId: string, announce = true) {
    clearUserMemoryDrafts(userId)
    clearJobSubmission(userId)
    if (announce) deletionEvents?.postMessage(userId)
    const marker = 'lecturevault.erased.' + userId
    try { localStorage.setItem(marker, '1') } catch { /* Retry after releasing space. */ }
    try {
      for (const key of Object.keys(localStorage)) {
        if (key === `lecturevault.ui.${userId}` || key === `lecturevault.space.${userId}` ||
          key === `lecturevault.generation-draft.${userId}` || key.startsWith(`lecturevault.note-draft.${userId}.`)) {
          localStorage.removeItem(key)
        }
      }
      localStorage.setItem(marker, '1')
    } catch { /* The in-memory marker still prevents another write by this editor. */ }
  },
  updateUser(user: User) { session = { ...session, user }; emit() },
  clear(error = '') { session = { ...session, user: null, error }; resetLibrary(); emit(); notifyAuth() },
  async logout() {
    await api('/auth/logout', { method: 'POST' })
    auth.clear()
  },
}

export const library = {
  subscribe,
  getSnapshot: () => state,
  reportError(error: unknown) { actionError = error instanceof Error ? error.message : 'Не удалось выполнить действие.'; emit() },
  dismissError() { actionError = ''; emit() },
  async loadNote(id: string, force = false) {
    const owner = session.user?.id
    if (!owner) return
    const key = `${owner}:${id}`
    if (noteRequests.has(key)) return noteRequests.get(key)
    if (!force && noteCache.has(id)) return noteCache.get(id)
    const request = api<Note>(`/notes/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000) }).then(result => {
      if (session.user?.id !== owner) return
      cacheNote(result)
      return noteCache.get(id)
    }).catch(error => {
      if (session.user?.id === owner && error instanceof ApiError && [403, 404].includes(error.status)) {
        noteCache.delete(id)
        state = { ...state, notes: state.notes.map(item => item.id === id ? { ...item, markdown: '', contentLoaded: false } : item) }
        emit()
      }
      throw error
    }).finally(() => { noteRequests.delete(key) })
    noteRequests.set(key, request); return request
  },
  async moveNote(id: string, courseId: string, path: string, confirmation?: string, currentCopy = false) {
    await api(`/notes/${id}/category`, { method: 'PUT', body: JSON.stringify({ courseId, path, existingOnly: true, confirmation, currentCopy }) })
    await syncAfterWrite()
  },
  async setCourseIcon(id: string, icon: string, path = '') {
    await api(`/courses/${id}/icon`, { method: 'PUT', body: JSON.stringify({ icon, path }) })
    await syncAfterWrite()
  },
  async deleteNote(id: string) { await api(`/notes/${id}`, { method: 'DELETE' }); noteCache.delete(id); await syncAfterWrite() },
  async deleteCourse(id: string) { await api(`/courses/${id}`, { method: 'DELETE' }); await syncAfterWrite() },
  async createCourse(title: string, workspace: 'personal' | 'shared') {
    const owner = session.user?.id
    const result = await api<{ id: string }>('/courses', { method: 'POST', body: JSON.stringify({ title: title.trim(), workspace }) })
    if (session.user?.id === owner) {
      if (!state.courses.some(course => course.id === result.id)) {
        state = { ...state, courses: [...state.courses, { id: result.id, title: title.trim(), workspace, ownerId: owner, role: 'owner', createdAt: Date.now() }] }
      }
      if (!state.expandedCourses.includes(result.id)) library.toggleCourse(result.id)
      void syncAfterWrite()
    }
    return result.id
  },
  async reorganizeCategory(id: string, path: string, operation: 'rename'|'remove-level', name: string) {
    const result = await api<{path: string}>(`/courses/${id}/folders`, {method: 'PATCH', body: JSON.stringify({path, operation, name})})
    await syncAfterWrite()
    return result.path
  },
  async moveCategory(id: string, path: string, courseId: string | null, parent: string, confirmation?: string) {
    const result = await api<{courseId: string; path: string}>(`/courses/${id}/location`, {
      method: 'PUT', body: JSON.stringify({ path, courseId, parent, confirmation }),
    })
    await syncAfterWrite()
    const expandedCourses = state.expandedCourses.filter(course => path || course !== id)
    state = { ...state, expandedCourses: [...new Set([...expandedCourses, result.courseId])] }
    savePreferences()
    return result
  },
  async createFolder(courseId: string, parent: string, name: string) {
    const owner = session.user?.id
    const result = await api<{path: string}>(`/courses/${courseId}/folders`, {method: 'POST', body: JSON.stringify({ parent, name })})
    if (session.user?.id === owner) {
      state = { ...state, courses: state.courses.map(course => course.id === courseId ? { ...course, folders: [...new Set([...(course.folders ?? []), result.path])] } : course) }
      void syncAfterWrite()
    }
    return result.path
  },
  async createNote(courseId: string, category = '') {
    const owner = session.user?.id
    const note = await api<Note>('/notes', { method: 'POST', body: JSON.stringify({ courseId, category }) })
    if (session.user?.id === owner) {
      cacheNote({ ...note, category })
      if (!state.expandedCourses.includes(courseId)) library.toggleCourse(courseId)
      void syncAfterWrite()
    }
    return note
  },
  saveNote(id: string, title: string, markdown: string, revision: number) {
    return changeNote(`/notes/${id}`, 'PATCH', { title, markdown, revision })
  },
  restoreNote(id: string, version: number, revision: number) {
    return changeNote(`/notes/${id}/revisions/${version}/restore`, 'POST', { revision })
  },
  async createJob(input: JobInput, transcriptionTarget: string, source?: File, pdf?: File, progress?: (percent: number) => void) {
    const owner = session.user?.id
    if (!owner) throw new Error('Войдите снова, чтобы создать задание.')
    const submissionId = jobSubmissionId(owner, input, source, pdf)
    const query = new URLSearchParams({ key: submissionId })
    if (input.provider === 'shared') {
      query.set('provider', 'shared')
      query.set('sharedTarget', input.sharedTarget ?? '')
    }
    await api('/courses/' + input.courseId + '/generation-capacity?' + query)
    if (owner !== session.user?.id) throw new Error('Войдите снова перед загрузкой.')
    const body = new FormData(); body.set('metadata', JSON.stringify(input))
    if (source) body.set(input.sourceKind ?? 'video', source)
    if (pdf) body.set('pdf', pdf)
    const headers = { 'X-LectureVault-STT': transcriptionTarget, 'Idempotency-Key': submissionId }
    const result = progress ? await uploadJob<{ id: string }>('/jobs', body, headers, progress) : await api<{ id: string }>('/jobs', { method: 'POST', body, headers })
    clearJobSubmission(owner, submissionId)
    if (owner === session.user?.id) {
      if (!state.jobs.some(job => job.id === result.id)) {
        const job: Job = { ...input, fromSaved: !!input.reuseJobId, id: result.id, createdAt: Date.now(), createdBy: owner, status: 'queued', attempt: 0 }
        state = { ...state, jobs: [...state.jobs, job] }
      }
      if (!state.expandedCourses.includes(input.courseId)) library.toggleCourse(input.courseId)
      void syncAfterWrite()
    }
    return result.id
  },
  async saveResult(id: string) {
    await api('/jobs/' + id + '/save-result', { method: 'POST' })
    await syncAfterWrite()
  },
  async cancel(id: string) { await api(`/jobs/${id}/cancel`, { method: 'POST' }); await syncAfterWrite() },
  async retry(job: Job, transcriptionTarget: string, recording?: File, progress?: (percent: number) => void) {
    const { id } = job
    const owner = session.user?.id
    const path = `/jobs/${id}/retry`
    const headers = { 'X-LectureVault-STT': transcriptionTarget }
    if (recording) {
      const body = new FormData()
      body.set(job.sourceKind === 'audio' ? 'audio' : 'video', recording)
      await uploadJob(path, body, headers, progress ?? (() => {}))
    } else await api(path, { method: 'POST', headers })
    if (owner === session.user?.id) {
      state = { ...state, jobs: state.jobs.map(job => job.id === id && job.status === 'failed' ? { ...job, status: 'queued', attempt: job.attempt + 1, error: undefined, canRetry: false, retryNeedsVideo: false, videoExpiresAt: undefined } : job) }
      void syncAfterWrite()
    }
  },
  async uploadImage(noteId: string, file: File) {
    const body = new FormData(); body.set('file', file)
    return (await api<{ url: string }>(`/notes/${noteId}/assets`, { method: 'POST', body })).url
  },
  async importLocal() {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return 0
    const result = await api<{ imported: number }>('/import', { method: 'POST', body: raw })
    await syncAfterWrite()
    return result.imported
  },
  async importMarkdown(body: string, courseId: string) {
    const owner = session.user?.id
    const { documents } = await api<{ documents: { id: string; title: string; status: 'imported' | 'existing' }[] }>('/notes/import-markdown', { method: 'POST', body })
    await syncAfterWrite()
    if (owner === session.user?.id && !state.expandedCourses.includes(courseId)) library.toggleCourse(courseId)
    return documents
  },
  hasLegacy() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}').courses?.length > 0 } catch { return false } },
  toggleCourse(id: string) { state = { ...state, expandedCourses: state.expandedCourses.includes(id) ? state.expandedCourses.filter(v => v !== id) : [...state.expandedCourses, id] }; savePreferences() },
  setReaderTheme(theme: 'light' | 'dark') { state = { ...state, readerTheme: theme }; savePreferences() },
  tick: () => refresh(),
  syncAfterWrite,
}

export function useLibrary() { return useSyncExternalStore(subscribe, library.getSnapshot) }
export function useLibrarySyncError() { return useSyncExternalStore(subscribe, () => syncError) }
export function useLibraryActionError() { return useSyncExternalStore(subscribe, () => actionError) }
export function useSession() { return useSyncExternalStore(subscribe, auth.getSnapshot) }

deletionEvents?.addEventListener('message', event => {
  const user = session.user?.id
  if (user && event.data === user) {
    auth.eraseLocalUserData(user, false)
    void auth.initialize(true)
  }
})
window.addEventListener('storage', event => {
  const user = session.user?.id
  if (user && event.key === 'lecturevault.erased.' + user) auth.eraseLocalUserData(user, false)
  if (event.key === 'lecturevault.auth-event') void auth.initialize(true)
})
window.addEventListener('pageshow', event => { if (event.persisted) void auth.initialize(true) })
