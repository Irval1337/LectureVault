import { execFileSync } from 'node:child_process'
import type { Page } from '@playwright/test'
import { test, expect, signIn, createCourse, headers, capture } from './fixtures'

const example = 'web/public/examples/hash-tables.pdf'
const exampleTitle = 'Хеш-таблицы и разрешение коллизий'
const text = 'Ключом в каталоге служит номер книги, значением — её название.'
const widths = [1440, 1024, 768, 390]

async function connect(page: Page) {
  expect((await page.request.post('/api/providers/openai/key', { headers, data: { baseUrl: 'http://model-api:8091/v1', apiKey: '' } })).ok()).toBe(true)
}
async function openForm(page: Page, id: string) {
  await page.goto('/new?course=' + id)
  await page.locator('#generation-provider').selectOption('openai')
  await expect(page.locator('#generation-model')).toHaveValue('local-study:v2')
}
async function submit(page: Page, speech = false) {
  const response = page.waitForResponse(r => r.url().endsWith('/api/jobs') && r.request().method() === 'POST')
  await page.getByRole('button', { name: 'Создать конспект', exact: true }).click()
  const created = await response
  expect(created.status(), await created.text()).toBe(201)
  const { id } = await created.json()
  await page.getByRole('link', { name: 'Открыть задание' }).click()
  const stages = page.locator('#stages-' + id)
  await expect(stages).toBeVisible()
  if (speech) await expect(stages).toContainText('Распознавание речи')
  else await expect(stages).not.toContainText('Распознавание речи')
  const job = page.locator('.job-item').filter({ has: page.locator('[aria-controls="stages-' + id + '"]') })
  await expect(job.getByRole('link', { name: 'Открыть', exact: true })).toBeVisible({ timeout: 90000 })
  return (await page.request.get('/api/jobs/' + id)).json()
}

// This is the regular production form + queue + worker. Only the external model is replaced in Compose.
test('the example attaches a real PDF without spending an attempt; explicit generation and reuse skip speech', { tag: '@smoke' }, async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const course = await createCourse(page.request, 'Алгоритмы и структуры данных')
  await connect(page)
  try {
    await page.route('**/api/state', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), transcriptionAllowed: false } })
    })
    let posts = 0
    page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/api/jobs')) posts++ })
    await openForm(page, course)
    await expect(page.getByRole('button', { name: 'Создать конспект' })).toBeDisabled()
    const tryExample = page.getByRole('button', { name: 'Попробовать на примере' })
    await tryExample.click()
    await expect(page.locator('.pdf-chip')).toHaveText(exampleTitle + '.pdf')
    await expect(page.locator('#note-title')).toHaveValue(exampleTitle)
    await expect(page.locator('#transcript-language')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'PDF', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Убрать PDF' }).click()
    await expect(page.locator('.pdf-chip')).toHaveCount(0)
    await expect(page.locator('#note-title')).toHaveValue('')
    await tryExample.click()
    await expect(page.getByText(/Генерация начнётся только/)).toContainText('может быть платной')
    await expect(page.getByText(/Из PDF модель получит только текст/)).toBeVisible()
    for (const width of widths) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      await capture(page, `source-example-${width}`)
    }
    expect(posts).toBe(0)
    const job = await submit(page)
    expect(job).toMatchObject({ sourceKind: 'pdf', provider: 'openai', mode: 'real', status: 'ready' })
    expect(job.transcriptAssetId).toBeUndefined()
    expect(job.pdfAssetId).toBeTruthy()
    expect(posts).toBe(1)
    await page.locator('.job-item.selected').getByRole('link', { name: 'Открыть' }).click()
    await expect(page.locator('.reader-meta')).toContainText('По презентации')
    await expect(page.locator('article')).toContainText('линейном пробировании')
    await expect(page.locator('article img[src*="/slides/3"]')).toBeVisible()
    await page.locator('.mobile-source summary').click()
    await expect(page.locator('.mobile-source')).not.toContainText(/Язык речи|Видеофайл|Расшифровка/)
    await page.locator('.mobile-source').getByRole('link', { name: 'Новый конспект' }).click()
    await expect(page.locator('.selected-file')).toContainText(job.pdfName)
    await expect(page.locator('#generation-model')).toHaveValue('local-study:v2')
    const reused = await submit(page)
    expect(reused).toMatchObject({ sourceKind: 'pdf', fromSaved: true, pdfAssetId: job.pdfAssetId, slidesReused: true })
    expect(reused.noteId).not.toBe(job.noteId)
    expect(posts).toBe(2)
  } finally { await page.request.post('/api/providers/openai/disconnect', { headers, data: {} }) }
})

test('pasted text and TXT + PDF retain the source, do not require speech and handle reload safely', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const course = await createCourse(page.request, 'Тексты')
  await connect(page)
  try {
    await openForm(page, course)
    await page.getByRole('button', { name: 'Текст', exact: true }).click()
    await page.locator('#note-title').fill('Структура каталога')
    const area = page.getByLabel('Исходный текст', { exact: true })
    await area.fill('  \n')
    await page.getByRole('button', { name: 'Создать конспект' }).click()
    await expect(page.locator('#source-error')).toContainText('Вставьте текст')
    await area.fill(text)
    await page.getByRole('link', { name: 'Настроить подключения' }).click()
    await page.getByRole('link', { name: 'Вернуться к конспекту' }).click()
    await expect(area).toHaveValue(text)
    expect(await page.evaluate(() => Object.values(localStorage).join())).not.toContain(text)
    await page.reload()
    await expect(page.getByText('После перезагрузки вставьте текст заново.')).toBeVisible()
    await expect(area).toHaveValue('')
    await area.fill(text)
    const job = await submit(page)
    expect(job.sourceKind).toBe('text')
    expect(await (await page.request.get('/api/assets/' + job.transcriptAssetId)).text()).toBe(text)
    await expect(page.locator('.job-item.selected').getByRole('link', { name: 'Исходный текст' })).toBeVisible()
    await openForm(page, course)
    await page.getByRole('button', { name: 'Текст', exact: true }).click()
    await page.locator('#text-file').setInputFiles({ name: 'Метод_цепочек.txt', mimeType: 'text/plain', buffer: Buffer.from(text) })
    await page.getByLabel('PDF-презентация').setInputFiles(example)
    await expect(page.locator('#note-title')).toHaveValue('Метод цепочек')
    const combined = await submit(page)
    expect(combined.pdfAssetId).toBeTruthy()
    expect(combined.sourceKind).toBe('text')
    await page.goto('/settings?course=' + course + '#storage')
    await page.getByLabel('Тип файла').selectOption('text')
    await expect(page.locator('.storage-files').getByRole('link', { name: 'Создать конспект' }).first()).toBeVisible()
  } finally { await page.request.post('/api/providers/openai/disconnect', { headers, data: {} }) }
})

test('MP3 and MP3 + slides share the audio cache, and the reader and recovery controls identify audio', async ({ page, accounts }) => {
  test.setTimeout(180000)
  await signIn(page, accounts.author)
  const course = await createCourse(page.request, 'Записи семинаров')
  const buffer = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'flite=text=Today we study hash tables. Each entry contains a key and a value.:voice=slt', '-f', 'mp3', 'pipe:1'])
  await connect(page)
  try {
    for (const pdf of [false, true]) {
      await openForm(page, course)
      await page.getByRole('button', { name: 'Аудио', exact: true }).click()
      await expect(page.locator('#audio-file')).toHaveAttribute('accept', '.mp3,.wav,.m4a,.ogg,.flac')
      await page.locator('#audio-file').setInputFiles({ name: pdf ? 'Открытая адресация.mp3' : 'Словари.mp3', mimeType: 'audio/mpeg', buffer })
      await page.getByLabel('Язык речи').selectOption('en')
      if (pdf) await page.getByLabel('PDF-презентация').setInputFiles(example)
      const job = await submit(page, true)
      expect(job.sourceKind).toBe('audio')
      expect(job.transcriptAssetId).toBeTruthy()
      expect(job.sourceAssetId).toBeUndefined()
      expect(!!job.pdfAssetId).toBe(pdf)
      if (pdf) expect(job.transcriptReused).toBe(true)
      await page.locator('.job-item.selected').getByRole('link', { name: 'Открыть' }).click()
      await expect(page.locator('.reader-meta')).toContainText(pdf ? 'Из аудио и PDF' : 'Из аудио')
      await expect(page.locator('.source-details:visible')).toContainText('Аудиофайл')
    }
    await openForm(page, course)
    await page.getByRole('button', { name: 'Аудио', exact: true }).click()
    await page.locator('#audio-file').setInputFiles({ name: 'Сбой.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('ID3broken') })
    await page.getByRole('button', { name: 'Создать конспект' }).click()
    await page.getByRole('link', { name: 'Открыть задание' }).click()
    const replacement = page.getByRole('button', { name: 'Заменить аудио' })
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), replacement.click()])
    expect(await chooser.element().getAttribute('accept')).toContain('.flac')
  } finally { await page.request.post('/api/providers/openai/disconnect', { headers, data: {} }) }
})
