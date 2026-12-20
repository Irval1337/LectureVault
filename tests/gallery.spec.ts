import { execFileSync } from 'node:child_process'
import { test, expect, signIn, createCourse, headers } from './e2e/fixtures'

if (process.env.LV_E2E_ISOLATED !== '1') throw new Error('Run the gallery only via tests/run_e2e.py in disposable Compose')

const exampleNote = `## Как найти книгу по номеру

В каталоге библиотеки хранятся пары **ключ — значение**. Если ключом служит номер книги, то по нему можно получить название, не просматривая весь каталог.

Хеш-функция переводит ключ в индекс ячейки. Для таблицы из семи ячеек возьмём остаток от деления:

$$h(k) = k \\bmod 7$$

Для номеров 12, 19 и 26 результат одинаковый — **5**. Такое совпадение индексов у разных ключей называют *коллизией*.

## Два способа разрешить коллизию

| Способ | Куда записать ключ 19 | Как найти ключ 26 |
| --- | --- | --- |
| Метод цепочек | В список ячейки 5 | Проверить ключи в списке |
| Открытая адресация | В соседнюю ячейку 6 | Пройти по пути 5 → 6 → 0 |

### Метод цепочек

В каждой ячейке хранится список пар. Если новый ключ уже есть в списке, обновляем значение. Иначе добавляем пару в конец. В нашем примере ключи расположатся так:

~~~text
5 → [12] → [19] → [26]
~~~

### Линейное пробирование

Вместо списка в каждой ячейке храним одну пару. Если место занято, проверяем следующие ячейки по кругу. После последней ячейки переходим к нулевой.

## Удаление элемента

Если пометить ячейку 6 пустой, поиск ключа 26 остановится раньше времени. Специальная метка удаления позволяет отличить освободившуюся ячейку от той, в которую ещё ни разу не записывали ключ.

## Коэффициент заполнения

Отношение числа ключей к размеру таблицы определяет её **коэффициент заполнения**: $\\alpha=n/m$. До удаления в таблице три ключа, поэтому $\\alpha=3/7$.

При равномерном распределении ключей и умеренной нагрузке среднее время поиска — $O(1)$. В худшем случае потребуется $O(n)$ сравнений.

## Вопросы для самопроверки

- Где окажется ключ 33, если ключ 19 удалён?
- Зачем при расширении таблицы пересчитывают индексы?
- Как изменится средняя длина цепочки, если увеличить число ячеек вдвое?`

// Seed only through the public API. The app, reader, parser, queue and worker are real;
// the compatible model in tests/compose.models.yaml checks its input and replies offline.
test('documentation screenshots with an isolated study library', async ({ page, accounts }) => {
  const request = page.request
  const widths = [1440, 1024, 768, 390]
  const resize = (width: number) => page.setViewportSize({ width, height: width === 390 ? 844 : width === 1440 ? 1000 : 960 })
  async function shot(name: string) {
    await page.mouse.move(0, 0)
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `test-results/gallery/${name}-${page.viewportSize()!.width}.png`, animations: 'disabled' })
  }
  async function series(name: string) {
    for (const width of widths) {
      await resize(width)
      await page.evaluate(() => scrollTo(0, 0))
      await shot(name)
    }
    await resize(1440)
  }
  async function folder(title: string, icon: string, subfolders: string[], workspace = 'personal') {
    const id = await createCourse(request, title, workspace)
    expect((await request.put(`/api/courses/${id}/icon`, { headers, data: { path: '', icon } })).ok()).toBe(true)
    for (const name of subfolders) {
      expect((await request.post(`/api/courses/${id}/folders`, { headers, data: { name } })).ok()).toBe(true)
    }
    return id
  }
  async function add(courseId: string, title: string, category = '', markdown = '') {
    const result = await request.post('/api/notes', { headers, data: { courseId, title, category, markdown } })
    expect(result.status()).toBe(201)
    return (await result.json()).id
  }

  await page.goto('/register')
  await expect(page.locator('#auth-confirm')).toBeVisible()
  await series('register')
  await signIn(page, accounts.author)
  await expect(page.getByRole('heading', { name: 'Нет папок' })).toBeVisible()
  await series('empty')
  await page.goto('/settings#connections')
  await expect(page.locator('.provider-row').first()).toBeVisible()
  await series('connections')

  const algorithms = await folder('Структуры данных', 'code', ['Лекции', 'Семинары'])
  const calculus = await folder('Математический анализ', 'math', ['Задачи'])
  const systems = await folder('Базы данных', 'book', ['Проект'], 'shared')
  const lab = await folder('Практикум', 'science', [])
  await add(algorithms, 'Динамические массивы', 'Лекции')
  await add(algorithms, 'Очередь и стек', 'Лекции')
  await add(calculus, 'Предел последовательности')
  await add(systems, 'Нормальные формы')
  await add(algorithms, 'Обход дерева', 'Семинары')
  await add(lab, 'План эксперимента')
  await add(systems, 'Транзакции и изоляция')
  await add(calculus, 'Производная композиции', 'Задачи')
  const note = await add(algorithms, 'Хеш-таблицы и коллизии', 'Лекции', exampleNote)
  await page.goto('/notes/' + note)
  await expect(page.locator('article')).toContainText('Коэффициент заполнения')
  await expect(page.locator('.context-sidebar a').first()).toBeVisible()
  await series('reader')
  for (const width of widths) {
    await resize(width)
    await page.locator('.reader-heading h1').click()
    await page.evaluate(() => scrollTo(0, 400))
    await expect(page.locator('.parent-folder')).toBeInViewport()
    await shot('scrolled')
    // Click the sticky control where the user sees it; locator.click() can scroll it back to the top.
    const position = await page.evaluate(() => scrollY)
    const box = await page.getByLabel('Действия заметки', { exact: true }).boundingBox()
    if (!box || !position) throw new Error('Expected the pinned toolbar in a scrolled note')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(page.locator('.action-menu-popover:popover-open')).toBeVisible()
    expect(await page.evaluate(() => scrollY)).toBe(position)
    await shot('reader-menu')
    await page.keyboard.press('Escape')
  }
  await resize(1440)
  await page.goto(`/notes/${note}/edit`)
  await expect(page.locator('.ProseMirror').first()).toContainText('Коэффициент заполнения')
  await series('editor')
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Библиотека' })).toBeVisible()
  await series('library')
  for (const width of widths) {
    await resize(width)
    await page.locator('main').getByLabel('Действия: Практикум', { exact: true }).click()
    await expect(page.locator('.action-menu-popover:popover-open')).toBeVisible()
    await shot('folder-menu')
    await page.keyboard.press('Escape')
    await page.getByRole('heading', { name: 'Библиотека' }).click()
  }

  async function openForm(path = '') {
    await page.goto(`/new?course=${algorithms}&folder=${encodeURIComponent(path)}`)
    await page.locator('#generation-provider').selectOption('openai')
    await expect(page.locator('#generation-model')).toHaveValue('local-study:v2')
  }
  async function submit() {
    const response = page.waitForResponse(r => r.url().endsWith('/api/jobs') && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Создать конспект', exact: true }).click()
    const result = await response
    expect(result.status()).toBe(201)
    const { id } = await result.json()
    const job = async () => (await request.get('/api/jobs/' + id)).json()
    await expect.poll(async () => (await job()).status, { timeout: 60000 }).toBe('ready')
    return (await job()).noteId
  }
  await resize(1440)
  const connection = await request.post('/api/providers/openai/key', { headers, data: { baseUrl: 'http://model-api:8091/v1', apiKey: '' } })
  expect(connection.ok()).toBe(true)
  await openForm('Лекции')
  await page.locator('#instructions').fill('Сравни метод цепочек и открытую адресацию. Сохрани формулы и примеры.')
  await page.getByRole('button', { name: 'Подробно', exact: true }).click()
  await series('generation')
  await page.getByRole('button', { name: 'Попробовать на примере' }).click()
  await expect(page.locator('.pdf-chip')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Создать конспект', exact: true })).toBeEnabled()
  await series('example')
  const fromPdf = await submit()

  await openForm()
  await page.getByRole('button', { name: 'Текст', exact: true }).click()
  await page.locator('#source-text').fill('В библиотечном каталоге ключом служит номер книги. Каждая запись содержит название, автора и год издания. Чтобы найти книгу, вычисляем индекс ячейки и сравниваем ключи.')
  await page.locator('#note-title').fill('Структура каталога')
  await series('text')
  await submit()

  await openForm()
  await page.getByRole('button', { name: 'Аудио', exact: true }).click()
  const buffer = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'flite=text=Today we study hash tables. Each entry contains a key and a value.:voice=slt', '-f', 'mp3', 'pipe:1'])
  await page.locator('#audio-file').setInputFiles({ name: 'Открытая адресация.mp3', mimeType: 'audio/mpeg', buffer })
  await page.locator('#transcript-language').selectOption('en')
  const pdf = await request.get('/examples/hash-tables.pdf')
  await page.getByLabel('PDF-презентация').setInputFiles({ name: 'Хеш-таблицы.pdf', mimeType: 'application/pdf', buffer: await pdf.body() })
  await page.getByRole('button', { name: 'Включить светлую тему' }).first().click()
  await series('audio-pdf')
  await submit()
  await page.goto('/queue')
  await expect(page.locator('.job-item')).toHaveCount(3)
  await series('queue')
  await page.goto('/notes/' + fromPdf)
  const slide = page.locator('article img')
  await expect(slide).toBeVisible()
  await slide.evaluate((img: HTMLImageElement) => img.decode())
  await series('slides')
})
