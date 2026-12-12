import { test, expect, createCourse, signIn, headers } from './fixtures'

test('changing destination on the same import page changes the saved document', async ({page, accounts}) => {
  await signIn(page, accounts.author)
  const old = await createCourse(page.request, 'Предыдущее назначение')
  const target = await createCourse(page.request, 'Новое назначение')
  await page.goto('/import?course=' + old)
  await expect(page.locator('#import-destination')).toHaveValue(old)
  await page.locator('.main-nav .mobile-new').click()
  await page.locator('#new-course').selectOption(target)
  await page.getByRole('dialog').getByRole('button', {name:'Импортировать Markdown'}).click()
  await expect(page.locator('#import-destination')).toHaveValue(target)
  await page.locator('.markdown-import input[type=file]').setInputFiles({
    name: 'Проверка назначения.md', mimeType:'text/markdown', buffer:Buffer.from('Содержание'),
  })
  await page.locator('.markdown-import button[type=submit]').click()
  await expect(page.locator('.import-results')).toBeVisible()
  const state = await (await page.request.get('/api/state')).json()
  expect(state.notes.filter((n: {title:string}) => n.title === 'Проверка назначения').map((n: {courseId:string}) => n.courseId)).toEqual([target])
})

test('open editor follows a remote revision and saves with the Russian layout', async ({page, accounts}) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Синхронизация')
  const {id} = await (await page.request.post('/api/notes', {headers, data:{courseId, title:'Версия 1', markdown:'Исходный текст'}})).json()
  const path = '/notes/' + id
  await page.goto(path + '/')
  await expect(page.locator('article')).toContainText('Исходный текст')
  await page.goto(path + '/edit/')
  await expect(page.locator('.ProseMirror').first()).toContainText('Исходный текст')
  const updated = await page.request.patch('/api' + path, {headers, data:{title:'Версия 2', markdown:'После обновления', revision:1}})
  expect(updated.ok()).toBe(true)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.locator('#editor-title')).toHaveValue('Версия 2')
  await expect(page.locator('.ProseMirror').first()).toContainText('После обновления')
  await page.locator('#editor-title').fill('Версия 3')
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', {key:'ы', code:'KeyS', ctrlKey:true})))
  await expect.poll(async () => (await (await page.request.get('/api' + path)).json()).title).toBe('Версия 3')
})

test('a read-only member can recover a local draft and cannot accidentally redirect a video', async ({page, browser, accounts}) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Смена роли', 'shared')
  const url = '/api/courses/' + courseId + '/members'
  expect((await page.request.post(url, {headers, data:{email:accounts.reader.email, role:'editor'}})).ok()).toBe(true)
  const {id} = await (await page.request.post('/api/notes', {headers, data:{courseId, title:'Материал'}})).json()
  const member = await browser.newPage()
  await signIn(member, accounts.reader)
  await createCourse(member.request, 'Другое назначение')
  await member.goto('/new?course=' + courseId)
  await member.locator('#note-title').fill('Новая запись')
  await member.goto('/notes/' + id + '/edit')
  await member.locator('#editor-title').fill('Мои правки')
  expect((await page.request.put(url + '/' + accounts.reader.id, {headers, data:{role:'viewer'}})).ok()).toBe(true)
  await member.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(member.getByRole('heading', {name:'Только чтение'})).toBeVisible()
  await expect(member.getByRole('button', {name:'Скачать черновик'})).toBeVisible()
  await expect(member.locator('main')).toContainText('Мои правки')
  await member.goto('/new?course=' + courseId)
  await expect(member.locator('#note-course')).toHaveValue('')
  await expect(member.locator('#note-title')).toHaveValue('Новая запись')
  await member.close()
})

test('drag rejects multiple videos and limits the automatic title', async ({page, accounts}) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Длинное имя видео')
  await page.goto('/new?course=' + courseId)
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    for (const name of ['Лекция.mp4', 'Семинар.mp4']) data.items.add(new File(['video'], name, {type:'video/mp4'}))
    return data
  })
  await page.locator('.dropzone').dispatchEvent('drop', {dataTransfer:transfer})
  await expect(page.locator('#source-error')).toContainText('Выберите одно видео')
  await expect(page.locator('#note-title')).toHaveValue('')
  await page.locator('#video-file').setInputFiles({name:'Д'.repeat(145) + '.mp4', mimeType:'video/mp4', buffer:Buffer.from('video')})
  await expect(page.locator('#note-title')).toHaveValue('Д'.repeat(120))
})

test('the generation timer advances across a minute even after a late queue visit', async ({page, accounts}) => {
  await signIn(page, accounts.author)
  const snapshot = await (await page.request.get('/api/state')).json()
  const start = Date.now()
  await page.clock.install({time: start})
  await page.clock.pauseAt(start + 3000)
  snapshot.jobs = [{id:'elapsed', courseId:snapshot.courses[0]?.id, status:'generating', title:'Таймер',
    model:'test', stageStartedAt:start - 56000, createdAt:start - 90000}]
  await page.route('**/api/state', route => route.fulfill({json:snapshot}))
  await page.goto('/queue?job=elapsed')
  const timer = page.locator('time[aria-label="Время ожидания ответа модели"]:visible')
  await expect(timer).toContainText('0:59')
  await page.clock.fastForward(2000)
  await expect(timer).toContainText('1:01')
  const bar = page.getByRole('progressbar', { name: 'Создание конспекта' })
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    const track = await bar.boundingBox()
    const time = await timer.boundingBox()
    expect(time!.x).toBeGreaterThan(track!.x + track!.width)
    expect(Math.abs(time!.y + time!.height / 2 - track!.y - track!.height / 2)).toBeLessThan(1)
  }
})

test('a chunk failure keeps the navigation and offers recovery', async ({page, accounts}) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Загрузка редактора')
  const {id} = await (await page.request.post('/api/notes', {headers, data:{courseId, title:'Страница'}})).json()
  await page.route('**/assets/editor-*.js', route => route.abort('failed'))
  await page.goto('/notes/' + id + '/edit')
  await expect(page.getByRole('button', {name:'Повторить загрузку'})).toBeVisible()
  await page.getByRole('link', {name:'В библиотеку', exact:true}).click()
  await expect(page.getByRole('heading', {name:'Библиотека'})).toBeVisible()
})

test('the mobile library describes matching note names with different roots', async ({page, accounts}) => {
  await signIn(page, accounts.author)
  const title = 'Одинаковое название'
  const roots = ['Аудит оценок', 'Аудит решений']
  for (const root of roots) {
    const courseId = await createCourse(page.request, root)
    expect((await page.request.post('/api/notes', {headers, data:{courseId, title}})).ok()).toBe(true)
  }
  await page.goto('/')
  const links = page.getByRole('main').getByRole('link', {name:title, exact:true})
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({width, height:844})
    await expect(links).toHaveCount(2)
    for (const root of roots) {
      await expect(page.getByRole('row').filter({hasText:title}).getByText(root, {exact:true}).filter({visible:true})).toHaveCount(1)
    }
    await expect(links.first()).toHaveAccessibleDescription(roots[1])
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  }
})
