import { test, expect, createCourse, headers, signIn } from './fixtures'

test('two tabs can revert, save and close without losing another tab’s draft', async ({ page, context, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Независимые черновики ' + Date.now())
  const note = await (await page.request.post('/api/notes', { headers, data: { courseId, title: 'На сервере', markdown: 'Исходный текст' } })).json()
  const path = '/notes/' + note.id + '/edit'
  const other = await context.newPage()
  await page.goto(path)
  await other.goto(path)
  const title = 'Название заметки'
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled()
  await expect(other.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled()
  await page.getByLabel(title).fill('Незавершённая лекция')
  await other.getByLabel(title).fill('Временное изменение')
  await other.getByLabel(title).fill(note.title)
  await other.getByLabel(title).fill('Сохранено во второй вкладке')
  await other.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(other.getByRole('status').filter({ hasText: 'Сохранено на сервере' })).toBeVisible()
  await expect(page.getByLabel(title)).toHaveValue('Незавершённая лекция')
  await other.locator('.editor-draft-copies summary').click()
  other.once('dialog', dialog => dialog.accept())
  await other.getByRole('button', { name: 'Удалить копию' }).click()
  await expect(other.getByRole('alert')).toContainText('Копия открыта в другой вкладке')

  await other.evaluate(({ user, otherUser, id }) => {
    const draft = { title: 'Старая локальная копия', markdown: 'До обновления', revision: 1 }
    localStorage.setItem(`lecturevault.note-draft.${user}.${id}`, JSON.stringify(draft))
    localStorage.setItem(`lecturevault.note-draft.${otherUser}.${id}`, JSON.stringify({ ...draft, title: 'Другой аккаунт' }))
  }, { user: accounts.author.id, otherUser: accounts.reader.id, id: note.id })
  await page.close()
  await other.close()
  const reopened = await context.newPage()
  await reopened.goto(path)
  await expect(reopened.getByLabel(title)).toHaveValue('Сохранено во второй вкладке')
  await reopened.locator('.editor-draft-copies summary').click()
  const list = reopened.locator('.editor-draft-copies')
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(list).toContainText('Старая локальная копия')
  await list.getByRole('listitem').filter({ hasText: 'Незавершённая лекция' }).getByRole('button', { name: 'Открыть копию' }).click()
  await expect(reopened.getByLabel(title)).toHaveValue('Незавершённая лекция')
  await expect(reopened.getByRole('alert')).toContainText('более новая версия')
  await reopened.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(reopened.getByRole('alert')).toContainText('уже изменён')
  expect((await (await reopened.request.get('/api/notes/' + note.id)).json()).title).toBe('Сохранено во второй вкладке')
  await reopened.getByRole('button', { name: 'Сравнить с серверной версией' }).click()
  await expect(reopened.getByLabel('Markdown на сервере')).toHaveValue('Исходный текст')
  await expect(reopened.locator('.editor-merge')).toContainText('Сохранено во второй вкладке')
  await reopened.getByLabel('Исходный Markdown').fill('Исходный текст и дополнение первой вкладки')
  await reopened.getByRole('button', { name: 'Сохранить объединённый текст' }).click()
  await expect(reopened.getByRole('status').filter({ hasText: 'Сохранено на сервере' })).toBeVisible()
  const merged = await (await reopened.request.get('/api/notes/' + note.id)).json()
  expect(merged.title).toBe('Незавершённая лекция')
  expect(merged.markdown).toBe('Исходный текст и дополнение первой вкладки')
  reopened.once('dialog', dialog => dialog.accept())
  await list.getByRole('listitem').filter({ hasText: 'Незавершённая лекция' }).getByRole('button', { name: 'Удалить копию' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list).toContainText('Старая локальная копия')
})

test('a full browser store keeps edits in this tab across a reader round trip', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Черновик при переполнении ' + Date.now())
  const note = await (await page.request.post('/api/notes', { headers, data: { courseId, title: 'На сервере', markdown: 'Исходный текст' } })).json()
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('lecturevault.note-draft.')) throw new DOMException('Память заполнена.', 'QuotaExceededError')
      return set.call(this, key, value)
    }
  })
  await page.goto('/notes/' + note.id + '/edit')
  await page.getByLabel('Название заметки').fill('Лекция в памяти')
  await page.getByRole('tab', { name: 'Markdown' }).click()
  await page.getByLabel('Исходный Markdown').fill('Правка при переполненном хранилище.')
  await expect(page.getByRole('alert')).toContainText('до закрытия или перезагрузки')
  await page.getByRole('link', { name: 'Чтение' }).click()
  await expect(page.locator('.quartz-reader article')).toContainText('Исходный текст')
  await page.getByRole('button', { name: 'Редактировать' }).click()
  await expect(page.getByLabel('Название заметки')).toHaveValue('Лекция в памяти')
  await expect(page.getByLabel('Текст заметки')).toContainText('Правка при переполненном хранилище.')
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Сохранено на сервере' })).toBeVisible()
  expect((await (await page.request.get('/api/notes/' + note.id)).json()).markdown).toBe('Правка при переполненном хранилище.')
})

for (const editing of [false, true]) {
  test(`failed note read can be retried in the ${editing ? 'editor' : 'reader'} after a successful library poll`, async ({ page, accounts }) => {
    await signIn(page, accounts.author)
    const courseId = await createCourse(page.request, 'Сбой чтения ' + Date.now())
    const note = await (await page.request.post('/api/notes', { headers, data: { courseId, title: 'Проба чтения', markdown: 'Содержимое заметки' } })).json()
    let status = 503
    await page.route('**/api/notes/' + note.id, route => status
      ? route.fulfill({ status, json: { detail: 'Сервис временно недоступен' } })
      : route.continue())
    await page.goto('/notes/' + note.id + (editing ? '/edit' : ''))
    await expect(page.getByRole('heading', { name: 'Не удалось открыть заметку' })).toBeVisible()
    const poll = page.waitForResponse('**/api/state')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await poll
    const retry = page.getByRole('button', { name: 'Повторить', exact: true })
    await expect(retry).toBeVisible()
    await expect(page.getByText('Открываем заметку…')).toHaveCount(0)
    status = 404
    await retry.click()
    await expect(page.getByRole('heading', { name: 'Заметка недоступна' })).toBeVisible()
    status = 0
    await retry.click()
    if (editing) await expect(page.getByLabel('Название заметки')).toHaveValue(note.title)
    else await expect(page.locator('.quartz-reader article')).toContainText(note.markdown)
  })
}

test('a confirmed note stays editable when refreshing the library fails', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const course = await createCourse(page.request, 'Сохранение без списка ' + Date.now())
  await page.goto('/courses/' + course)
  await expect(page.getByText('Папка пока пуста.')).toBeVisible()
  const stale = await (await page.request.get('/api/state')).json()
  let release!: () => void
  let started!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const pollStarted = new Promise<void>(resolve => { started = resolve })
  let first = true
  let failed = true
  let writes = 0
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/notes')) writes++ })
  await page.route('**/api/state', async route => {
    if (first) { first = false; started(); await hold; return route.fulfill({ json: stale }) }
    return failed ? route.fulfill({ status: 503, json: { detail: 'Список временно недоступен' } }) : route.continue()
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await pollStarted
  await page.locator('.desktop-sidebar').getByRole('button', { name: 'Добавить заметку', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Создать заметку', exact: true }).click()
  await expect(page.getByLabel('Название заметки')).toBeVisible()
  release()
  await expect(page.getByRole('alert')).toContainText('Изменения сохранены на сервере.')
  const id = new URL(page.url()).pathname.split('/')[2]
  expect((await page.request.get('/api/notes/' + id)).ok()).toBe(true)
  failed = false
  await page.getByRole('button', { name: 'Обновить список' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(writes).toBe(1)
})

test('recognition shows resume, measured ETA and retry countdown even when the percent stays unchanged', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Продолжение распознавания')
  const state = await (await page.request.get('/api/state')).json()
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 2000)
  const progress = { percent: 45, completed: 18, total: 40, resumeFrom: 19 }
  const job = { id: 'stt', courseId, createdBy: accounts.author.id, title: 'Длинная лекция', status: 'transcribing',
    mode: 'real', recognitionPercent: 45, recognition: progress, attempt: 1 }
  let update: object = { ...state, jobs: [job], sync: 'speech' }
  await page.route('**/api/state', route => route.fulfill({ json: update }))
  await page.goto('/queue?job=stt')
  const steps = page.locator('#stages-stt')
  await expect(page.locator('.job-status')).toContainText('Распознавание речи — 45%')
  await expect(steps).toContainText('Обработано 18 из 40 фрагментов')
  await expect(steps).toContainText('Продолжение распознавания с 19-го фрагмента')
  await expect(steps.getByLabel('Распознано аудио')).toHaveAttribute('value', '45')
  const poll = async (changes: object) => {
    update = { sync: 'speech', progress: { stt: 45 }, recognition: { stt: { ...progress, ...changes } } }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  }
  await poll({ etaSeconds: 180 })
  await expect(steps).toContainText('Осталось примерно 3 минуты')
  await poll({ retryNumber: 2, retryLimit: 3, retryAt: now + 12000, possiblyBilled: true })
  await expect(steps).toContainText('Повторная попытка 2 из 3 через 10 секунд')
  await expect(steps).toContainText('Возможна повторная оплата')
  await page.clock.fastForward(2000)
  await expect(steps).toContainText('через 8 секунд')
  await page.setViewportSize({ width: 320, height: 740 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.route('**/api/jobs/stt/cancel', route => {
    update = { ...state, jobs: [{ ...job, recognition: undefined, status: 'cancelled' }] }
    return route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('button', { name: 'Отменить', exact: true }).click()
  await expect(page.locator('.job-status')).toContainText('Отменено')
  await expect(steps.locator('.recognition-details')).toHaveCount(0)
})

test('a transcription timeout offers the retained video until expiry and keeps retry errors local', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Обработка видео')
  const state = await (await page.request.get('/api/state')).json()
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 2000)
  const job = {
    id: 'timeout', courseId, title: 'Параллельное исполнение запросов', createdBy: accounts.author.id,
    status: 'failed', failedStage: 'transcribing', errorCode: 'STT_TIMEOUT', error: 'Истекло время ожидания сервиса распознавания.',
    mode: 'real', provider: 'shared', model: 'study-v2', canRetry: true, videoExpiresAt: now + 60000, pdfName: 'Слайды.pdf',
  }
  await page.route('**/api/state', route => route.fulfill({ json: { ...state, jobs: [job] } }))
  await page.goto('/queue?job=timeout')
  const row = page.locator('.job-item')
  await expect(row.getByText('Сервис распознавания не ответил вовремя.')).toBeVisible()
  await expect(row.getByText('Ошибка', { exact: true })).toHaveCount(0)
  await expect(row.getByRole('link', { name: 'Настроить подключения' })).toHaveCount(0)
  await expect(row.getByText(/Видео доступно до/)).toBeVisible()
  await expect(page.locator('#stages-timeout .step-failed')).toContainText('Распознавание речи')
  await expect(page.locator('#stages-timeout')).not.toContainText(job.model)
  const retry = row.getByRole('button', { name: 'Повторить', exact: true })
  await expect(row.getByRole('button', { name: 'Заменить видео' })).toBeVisible()
  await page.route('**/api/jobs/timeout/retry', route => route.fulfill({ status: 503, json: { detail: 'Сервис временно недоступен.' } }))
  await retry.click()
  await expect(row.getByRole('alert')).toContainText('Сервис временно недоступен.')
  await expect(row.getByText(/не ответил вовремя/)).toHaveCount(0)
  await page.clock.fastForward(61000)
  await expect(row.getByRole('button', { name: 'Загрузить заново' })).toBeVisible()
  await expect(row.getByText(/Видео доступно до/)).toHaveCount(0)
  await expect(retry).toHaveCount(0)
})

test('failed jobs offer controls for the affected stage, material and user at narrow widths', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Работа с конспектами')
  const state = await (await page.request.get('/api/state')).json()
  const base = { courseId, createdBy: accounts.author.id, status: 'failed', mode: 'real', provider: 'shared',
    failedStage: 'generating', transcriptAssetId: 'text', canRetry: true }
  const jobs = [
    { ...base, id: 'pending', title: 'Готовый результат', errorCode: 'NOTE_QUOTA_RESULT', canRetry: false },
    { ...base, id: 'limited', title: 'Лимит модели', errorCode: 'SHARED_LIMIT' },
    { ...base, id: 'other', title: 'Чужое задание', createdBy: accounts.reader.id, errorCode: 'SHARED_LIMIT' },
    { ...base, id: 'unknown', title: 'Д'.repeat(120), error: 'Неизвестная ошибка ' + 'x'.repeat(150) },
  ]
  await page.route('**/api/state', route => route.fulfill({ json: { ...state, jobs } }))
  await page.goto('/queue?job=pending')
  const pending = page.locator('.job-item').filter({ hasText: 'Готовый результат' })
  await expect(pending).toContainText('Конспект готов')
  await expect(pending.getByRole('link', { name: 'Скачать Markdown' })).toHaveAttribute('href', '/api/jobs/pending/result.md')
  await expect(pending.getByRole('button', { name: 'Повторить' })).toHaveCount(0)
  await expect(page.locator('#stages-pending .step-done')).toHaveCount(3)
  await expect(page.locator('#stages-pending .step-failed')).toHaveCount(0)
  const limited = page.locator('.job-item').filter({ hasText: 'Лимит модели' })
  await expect(limited.getByRole('link', { name: 'Настроить подключения' })).toHaveAttribute('href', '/settings#connections')
  await expect(limited.getByRole('link', { name: 'Выбрать модель' })).toHaveAttribute('href', '/new?fromJob=limited&course=' + courseId)
  const other = page.locator('.job-item').filter({ hasText: 'Чужое задание' })
  await expect(other.getByRole('button', { name: 'Повторить' })).toHaveCount(0)
  await expect(other.getByRole('link', { name: 'Настроить подключения' })).toHaveCount(0)
  await expect(page.getByText(/Неизвестная ошибка/)).toBeVisible()
  for (const width of [1920, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(limited.getByRole('link', { name: 'Выбрать модель' })).toBeVisible()
  }
  await page.route('**/api/jobs/pending/save-result', route => route.fulfill({ status: 507, json: { detail: 'Освободите место.' } }))
  await pending.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(pending.getByRole('alert')).toContainText('Освободите место.')
  await expect(pending.getByRole('link', { name: 'Скачать Markdown' })).toBeVisible()
})

test('remote speech access is visible before upload and retry sends the video to the existing job', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Повтор распознавания ' + Date.now())
  const snapshot = await (await page.request.get('/api/state')).json()
  const job = {
    id: 'retry-source', courseId, title: 'Неоконченная лекция', sourceName: 'Лекция.mp4', pdfName: 'Слайды.pdf',
    createdBy: accounts.author.id, createdAt: Date.now(), mode: 'real', sourceType: 'file', status: 'failed',
    length: 'medium', preset: 'lecture', instructions: '', provider: 'openai', attempt: 1, retryNeedsVideo: true,
    failedStage: 'transcribing', canRetry: false, transcriptAssetId: 'unavailable-transcript',
  }
  let allowed = false
  let transcriptionProvider = 'openrouter'
  let transcriptionHost = 'openrouter.ai'
  let transcriptionTarget = 'first-speech-target'
  await page.route('**/api/state', route => route.fulfill({
    json: { ...snapshot, jobs: [job], transcriptionAllowed: allowed, transcriptionProvider,
      ...(transcriptionProvider === 'local' ? {} : { transcriptionHost, transcriptionTarget }) },
  }))
  await page.route('**/api/providers', route => route.fulfill({ json: { providers: [
    { id: 'codex', name: 'Codex', connected: true, login: {}, models: [{ id: 'study', name: 'Study', efforts: [] }] },
  ] } }))
  await page.goto('/new?course=' + courseId)
  await expect(page.getByText('Ключ сервиса предоставляет', { exact: false })).toHaveCount(0)
  await expect(page.getByText('Распознавание видео и аудио отключено для вашего аккаунта.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Создать конспект', exact: true })).toBeDisabled()
  allowed = true
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const recipient = page.getByText('Для распознавания аудио будет отправлено', { exact: false })
  await expect(recipient).toContainText(transcriptionHost)
  for (const kind of ['Аудио', 'PDF', 'Текст', 'Видео']) {
    await page.getByRole('button', { name: kind, exact: true }).click()
    await expect(recipient).toHaveCount(['Видео', 'Аудио'].includes(kind) ? 1 : 0)
  }
  await page.getByLabel('Видеофайл', { exact: true }).setInputFiles({ name: 'Лекция.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video') })
  const rejected = 'Сервис распознавания изменился. Обновите страницу.'
  let submitStatus = 409
  await page.route('**/api/jobs', route => route.fulfill({ status: submitStatus, json: { detail: rejected } }))
  const sending = page.waitForRequest(request => request.url().endsWith('/api/jobs') && request.method() === 'POST')
  await page.getByRole('button', { name: 'Создать конспект', exact: true }).click()
  const uploadRequest = await sending
  expect(await uploadRequest.headerValue('X-LectureVault-STT')).toBe(transcriptionTarget)
  const submissionId = await uploadRequest.headerValue('Idempotency-Key')
  expect(submissionId).toMatch(/^[a-f0-9-]{36}$/)
  await expect(page.locator('.upload-popup-error')).toHaveText(rejected)
  submitStatus = 503
  const resending = page.waitForRequest(request => request.url().endsWith('/api/jobs') && request.method() === 'POST')
  await page.getByRole('button', { name: 'Создать конспект', exact: true }).click()
  expect(await (await resending).headerValue('Idempotency-Key')).toBe(submissionId)
  await expect(page.getByRole('link', { name: 'Проверить очередь' })).toBeVisible()

  allowed = false
  await page.goto('/queue?job=' + job.id)
  const retry = page.getByRole('button', { name: 'Загрузить заново' })
  await expect(page.locator('.job-retry')).toContainText('Распознавание видео и аудио отключено')
  await expect(retry).toHaveCount(0)
  allowed = true
  transcriptionProvider = 'openai'
  transcriptionHost = 'speech.example.org'
  transcriptionTarget = 'second-speech-target'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(retry).toBeEnabled()
  await expect(recipient).toContainText(transcriptionHost)
  await expect(page.locator('.job-retry')).not.toContainText('оплачены повторно')
  let finish!: () => void
  const pause = new Promise<void>(resolve => { finish = resolve })
  let upload = ''
  let retryTarget: string | null = null
  await page.route('**/api/jobs/' + job.id + '/retry', async route => {
    upload = route.request().postDataBuffer()!.toString()
    retryTarget = await route.request().headerValue('X-LectureVault-STT')
    await pause
    job.status = 'queued'
    return route.fulfill({ json: { ok: true } })
  })
  const choosing = page.waitForEvent('filechooser')
  await retry.click()
  await (await choosing).setFiles({ name: job.sourceName, mimeType: 'video/mp4', buffer: Buffer.from('replacement-video-content') })
  await expect(page.locator('.upload-popup .progress-meter')).toBeVisible()
  await expect(retry).toBeDisabled()
  finish()
  await expect(page.locator('.job-status')).toHaveText('В очереди')
  await expect(page.locator('.upload-popup')).toContainText('Задание в очереди')
  expect(upload).toContain('name="video"')
  expect(upload).toContain('replacement-video-content')
  expect(retryTarget).toBe(transcriptionTarget)

  Object.assign(job, { status: 'failed', failedStage: 'generating', transcriptAssetId: 'transcript', canRetry: true, retryNeedsVideo: false })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('button', { name: 'Повторить', exact: true })).toBeEnabled()
  await expect(page.locator('.job-retry p')).toHaveCount(0)

  const asset = { id: 'legacy-video', name: 'Архив.mp4', kind: 'video', size: 12, courseId, courseTitle: 'Архив', jobs: [], notes: [], canArchive: true, archiveHasTranscript: false, conversion: 'failed' }
  await page.route('**/api/storage', route => route.fulfill({ json: {
    limit: 1024, used: 12, temporary: 0, reserved: 0, editorPercent: 25, editorUsed: 0, groups: [[asset.id]], items: [asset],
  } }))
  await page.goto('/settings#storage')
  await page.getByRole('button', { name: 'Оставить расшифровку' }).click()
  const archive = page.getByRole('dialog', { name: 'Оставить расшифровку?' })
  await expect(archive).not.toContainText('оплачены повторно')
  await expect(archive).toContainText(transcriptionHost)
  const archiveUrl = '**/api/storage/assets/' + asset.id + '/archive'
  await page.route(archiveUrl, route => asset.archiveHasTranscript ? route.fulfill({ json: { ok: true } }) : route.fulfill({ status: 409, json: { detail: rejected } }))
  const archiving = page.waitForRequest(archiveUrl)
  await archive.getByRole('button', { name: 'Распознать видео' }).click()
  expect(await (await archiving).headerValue('X-LectureVault-STT')).toBe(transcriptionTarget)
  await expect(archive.getByRole('alert')).toHaveText(rejected)
  // A change to local Whisper omits the two remote fields in the next full snapshot.
  transcriptionProvider = 'local'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(archive).not.toContainText(transcriptionHost)
  const localArchive = page.waitForRequest(archiveUrl)
  await archive.getByRole('button', { name: 'Распознать видео' }).click()
  expect(await (await localArchive).headerValue('X-LectureVault-STT')).toBe('local')
  await expect(archive.getByRole('alert')).toHaveText(rejected)
  transcriptionProvider = 'openai'
  allowed = false
  asset.archiveHasTranscript = true
  await page.reload()
  await page.getByRole('button', { name: 'Оставить расшифровку' }).click()
  await expect(archive).toContainText('Расшифровка TXT уже сохранена')
  await expect(archive).not.toContainText('speech.example.org')
  const usingExisting = page.waitForRequest(archiveUrl)
  await archive.getByRole('button', { name: 'Оставить расшифровку', exact: true }).click()
  expect(await (await usingExisting).headerValue('X-LectureVault-STT')).toBe('existing')
})
