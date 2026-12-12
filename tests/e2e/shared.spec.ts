import { test, expect, signIn, createCourse } from './fixtures'

test('shared generation, account priority, a one-off override and recovery without a personal charge', async ({ page, accounts }) => {
  await signIn(page, accounts.reader)
  const course = await createCourse(page.request, 'Общие модели ' + Date.now())
  const path = '/new?course=' + course
  let connected = false
  let remaining = 2
  let priority: string | null = null
  let enabled = true
  const model = { id: 'openai/study', name: 'Study', efforts: [] }
  let release!: () => void
  const catalogReady = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/providers', async route => {
    await catalogReady
    await route.fulfill({ json: {
      preferredProvider: priority,
      providers: [
        { id: 'codex', name: 'Codex', connected, login: {}, models: connected ? [{ ...model, id: 'personal' }] : [] },
        ...(enabled ? [{ id: 'shared', name: 'Бесплатная модель', connected: !!remaining, sharedTarget: 'fixed', service: 'OpenRouter',
          models: [model], dailyLimit: 10, userDailyLimit: 3, remaining, resetAt: Date.now() + 1000000,
          message: remaining ? undefined : 'Бесплатный лимит на сегодня исчерпан.' }] : []),
      ]
    } })
  })
  await page.route('**/api/providers/preference', route => {
    expect(route.request().method()).toBe('PUT')
    priority = route.request().postDataJSON().provider
    return route.fulfill({ json: { preferredProvider: priority } })
  })
  const select = page.getByLabel('Провайдер', { exact: true })
  const setting = page.getByLabel('Провайдер по умолчанию')
  await page.goto(path)
  await page.getByLabel('Видеофайл', { exact: true }).setInputFiles({ name: 'Лекция.mp4', mimeType: 'video/mp4', buffer: Buffer.from('0000ftypmp42') })
  const title = page.getByLabel('Название', { exact: true })
  await title.fill('Параллельные вычисления')
  release()
  await expect(select).toHaveValue('shared')
  await expect(select.locator('option:checked')).toHaveText('Бесплатная модель')
  await expect(title).toHaveValue('Параллельные вычисления')
  await expect(page.locator('.shared-details')).toContainText('2 из 3')
  await expect(page.locator('#generation-model')).toHaveCount(0)
  connected = true
  await page.getByRole('link', { name: 'Настроить подключения' }).click()
  await expect(setting).toHaveValue('shared')
  await setting.selectOption('codex')
  await expect(page.getByText('Выбор по умолчанию сохранён.')).toBeVisible()
  await page.getByRole('link', { name: 'Вернуться к конспекту' }).click()
  await expect(select).toHaveValue('codex')
  await expect(page.locator('#generation-model')).toHaveValue('personal')
  await expect(page.locator('.selected-file')).toContainText('Лекция.mp4')
  await select.selectOption('shared')
  expect(priority).toBe('codex')
  let uploads = 0
  await page.route('**/api/jobs', route => { uploads++; return route.abort() })
  await page.route('**/generation-capacity?*', route => {
    expect(route.request().url()).toContain('provider=shared')
    expect(route.request().url()).toContain('sharedTarget=fixed')
    remaining = 0
    return route.fulfill({ status: 429, json: { detail: { field: 'provider', code: 'SHARED_LIMIT', message: 'Лимит исчерпан.' } } })
  })
  const submit = page.getByRole('button', { name: 'Создать конспект', exact: true })
  await submit.click()
  await expect(page.locator('.shared-details')).toContainText('исчерпан')
  await expect(submit).toBeDisabled()
  await expect(select).toHaveValue('shared')
  expect(uploads).toBe(0)
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  remaining = 2
  await page.getByRole('button', { name: 'Обновить статус' }).click()
  await expect(submit).toBeEnabled()
  await page.getByRole('link', { name: 'Настроить подключения' }).click()
  await expect(setting).toHaveValue('codex')
  await setting.selectOption('shared')
  await expect(page.getByText('Выбор по умолчанию сохранён.')).toBeVisible()
  enabled = false
  await page.getByRole('link', { name: 'Вернуться к конспекту' }).click()
  await expect(page.getByRole('link', { name: 'Подключить в настройках' })).toBeVisible()
  await expect(submit).toBeDisabled()
  await select.selectOption('codex')
  await expect(submit).toBeEnabled()
  await expect(page.locator('.selected-file')).toContainText('Лекция.mp4')
  expect(priority).toBe('shared')
})
