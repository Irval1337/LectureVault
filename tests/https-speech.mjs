import { execFileSync } from 'node:child_process'
import { expect } from '@playwright/test'

// Runs inside the authenticated HTTPS acceptance session, against the offline STT service.
export async function checkSpeech(page) {
  const webm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'])
  const silence = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'anullsrc=r=16000:cl=mono:duration=2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'])
  const { courseId, target } = await page.evaluate(async () => {
    const state = await (await fetch('/api/state')).json()
    if (state.transcriptionProvider !== 'openrouter' || !state.transcriptionAllowed) throw Error('Remote STT unavailable')
    const key = await fetch('/api/providers/openai/key', {
      method: 'POST', headers: { 'X-LectureVault': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://model-api:8091/v1', apiKey: '' }),
    })
    if (!key.ok) throw Error(await key.text())
    return { courseId: state.courses[0].id, target: state.transcriptionTarget }
  })

  let source
  for (const reused of [false, true]) {
    const id = await page.evaluate(async ({ base64, courseId, target }) => {
      const form = new FormData()
      form.append('metadata', JSON.stringify({ courseId, title: 'HTTPS STT', provider: 'openai',
        model: 'local-study:v2', targetWords: 750, language: 'ru' }))
      const file = new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: 'video/webm' })
      form.append('video', file, 'lecture.webm')
      const response = await fetch('/api/jobs', { method: 'POST', headers: { 'X-LectureVault': '1', 'X-LectureVault-STT': target }, body: form })
      if (!response.ok) throw Error(await response.text())
      return (await response.json()).id
    }, { base64: (reused ? webm : silence).toString('base64'), courseId, target })
    if (!reused) {
      await checkVideoRetry(page, id, webm)
      await expect(page.locator('.recognition-details')).toContainText('Повторная попытка 1 из 3 через', { timeout: 30000 })
    }
    await expect.poll(() => page.evaluate(async id => {
      const job = await (await fetch('/api/jobs/' + id)).json()
      if (job.status === 'failed') throw Error(job.errorCode + ' ' + job.error)
      return job.status
    }, id), { timeout: 60000 }).toBe('ready')
    const result = await page.evaluate(async id => {
      const job = await (await fetch('/api/jobs/' + id)).json()
      if (job.sourceAssetId || job.videoExpiresAt) throw Error('Temporary video survived recognition')
      const transcript = await (await fetch('/api/assets/' + job.transcriptAssetId)).text()
      const markdown = await (await fetch('/api/notes/' + job.noteId + '/export')).text()
      return { transcript, markdown, reused: job.transcriptReused }
    }, id)
    expect(result.transcript).toBe('Тестовая расшифровка получена через аудио API.')
    expect(result.markdown).toContain(result.transcript)
    expect(result.reused).toBe(reused)
    source = id
  }
  console.log('PASS: HTTPS upload → FFmpeg MP3 → OpenRouter-compatible STT (429, Retry-After) → Markdown and TXT, including cache reuse.')
  await checkSharedGeneration(page, courseId, source)
}

async function checkVideoRetry(page, id, replacement) {
  const job = () => page.evaluate(async id => (await fetch('/api/jobs/' + id)).json(), id)
  await expect.poll(job, { timeout: 30000 }).toMatchObject({ status: 'failed', errorCode: 'NO_SPEECH', canRetry: true })
  const { videoExpiresAt, sourceAssetId, attempt } = await job()
  expect(videoExpiresAt).toBeGreaterThan(Date.now())
  expect(sourceAssetId).toBeTruthy()
  await page.goto(new URL(page.url()).origin + '/queue?job=' + id)
  const retryUrl = '**/api/jobs/' + id + '/retry'
  const response = page.waitForResponse(retryUrl)
  await page.getByRole('button', { name: 'Повторить', exact: true }).click()
  expect((await response).request().postData()).toBeFalsy()
  await expect.poll(job, { timeout: 30000 }).toMatchObject({
    status: 'failed', errorCode: 'NO_SPEECH', attempt: attempt + 1, sourceAssetId, videoExpiresAt,
  })
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Заменить видео' }).click()
  const replaced = page.waitForResponse(retryUrl)
  await (await chooser).setFiles({ name: 'replacement.webm', mimeType: 'video/webm', buffer: replacement })
  expect((await replaced).ok()).toBe(true)
  console.log('PASS: Silent video → retry without upload or deadline extension → replacement via HTTPS.')
}

async function checkSharedGeneration(page, courseId, source) {
  const origin = new URL(page.url()).origin
  await page.goto(origin + '/settings#connections')
  const preference = page.getByLabel('Провайдер по умолчанию')
  await expect(preference).toHaveValue('shared')
  await preference.selectOption('openai')
  await expect(page.getByText('Выбор по умолчанию сохранён.')).toBeVisible()
  await page.reload()
  await expect(preference).toHaveValue('openai')
  await preference.selectOption('shared')
  await expect(page.getByText('Выбор по умолчанию сохранён.')).toBeVisible()
  page.once('dialog', dialog => dialog.accept())
  const personal = page.locator('.provider-row').filter({ hasText: 'Свой API' })
  await personal.getByRole('button', { name: 'Отключить', exact: true }).click()
  await expect(personal).toContainText('Не подключён')
  await page.goto(origin + '/new?course=' + courseId + '&fromJob=' + source)
  const select = page.getByLabel('Провайдер', { exact: true })
  await expect(select).toHaveValue('shared')
  await expect(page.locator('.shared-details')).toContainText('1 из 1')
  const submitted = page.waitForResponse(response => response.url().endsWith('/api/jobs') && response.request().method() === 'POST')
  const submit = page.getByRole('button', { name: 'Создать конспект', exact: true })
  await submit.click()
  const response = await submitted
  if (response.status() !== 201) throw Error(await response.text())
  const { id } = await response.json()
  await expect.poll(() => page.evaluate(async id => {
    const job = await (await fetch('/api/jobs/' + id)).json()
    if (job.status === 'failed') throw Error(job.errorCode + ' ' + job.error)
    return [job.status, job.provider, job.model]
  }, id), { timeout: 30000 }).toEqual(['ready', 'shared', 'local-free:v1'])
  await page.goto(origin + '/new?course=' + courseId)
  await expect(select).toHaveValue('shared')
  await expect(submit).toBeDisabled()
  await expect(page.getByRole('link', { name: 'Подключить в настройках' })).toBeVisible()
  await expect(page.locator('.shared-details')).toContainText('лимит на сегодня исчерпан')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('synthetic-shared-key')
  console.log('PASS: Shared model priority, transcript reuse without a personal account and daily quota.')
}
