import type { Page } from '@playwright/test'
import { test, expect, createCourse, headers, shots, signIn } from './fixtures'

async function checkMenu(page: Page) {
  const menu = page.locator('.action-menu-popover:popover-open')
  await expect(menu).toHaveCount(1)
  await expect(menu).toBeVisible()
  expect(await menu.evaluate(panel => {
    const rect = panel.getBoundingClientRect()
    return rect.top >= 7 && rect.left >= 7 && rect.bottom <= innerHeight - 7 && rect.right <= innerWidth - 7
      && panel.scrollWidth <= panel.clientWidth && document.documentElement.scrollWidth <= innerWidth
  })).toBe(true)
  return menu
}

test('a sticky parent link returns from a long note opened directly, with no dependence on history', async ({ page, accounts }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Основы программирования')
  const parent = 'Лекции'
  const folder = 'Словари и множества'
  const category = parent + '/' + folder
  for (const data of [{ name: parent }, { name: folder, parent }]) {
    expect((await page.request.post(`/api/courses/${courseId}/folders`, { headers, data })).ok()).toBe(true)
  }
  const title = 'Выбор структуры данных'
  const markdown = Array.from({ length: 20 }, (_, i) => `## Раздел ${i + 1}\n\n` + 'Словарь хранит значения по ключам, а множество позволяет быстро проверить принадлежность элемента. '.repeat(6)).join('\n\n')
  const response = await page.request.post('/api/notes', { headers, data: { courseId, title, category, markdown } })
  const { id } = await response.json()
  const href = `/courses/${courseId}?` + new URLSearchParams({ folder: category })
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 960 })
    await page.goto('/notes/' + id)
    await expect(page.locator('article')).toContainText('Раздел 20')
    await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight / 2) })
    const link = page.getByRole('link', { name: `К папке «${folder}»`, exact: true })
    await expect(link).toHaveAttribute('href', href)
    await expect(link).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => scrollY > 1200 && document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: shots + `reader-scrolled-${width}.png`, animations: 'disabled' })
    const actions = page.getByLabel('Действия заметки', { exact: true })
    // Dismiss in the very same task, before the browser dispatches details.toggle.
    expect(await actions.evaluate(trigger => {
      trigger.click()
      const open = () => !!document.querySelector('.action-menu-popover:popover-open')
      const shown = open()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      return shown && !open() && document.activeElement === trigger
    })).toBe(true)
    await actions.click()
    const menu = await checkMenu(page)
    await expect(menu.getByRole('link', { name: 'Открыть', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('button', { name: 'Удалить заметку' })).toBeVisible()
    await page.keyboard.press('End')
    await expect(menu.getByRole('button', { name: 'Удалить заметку' })).toBeFocused()
    await page.screenshot({ path: shots + `reader-actions-${width}.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(actions).toBeFocused()
    await page.getByLabel('Полный путь к папке').click()
    const path = await checkMenu(page)
    await expect(path.getByRole('link', { name: folder, exact: true })).toHaveAttribute('href', href)
    await page.keyboard.press('Escape')
    await link.click()
    await expect(page).toHaveURL(href)
    await expect(page.getByRole('main').getByRole('heading', { name: folder })).toBeVisible()
    await expect(page.locator('.note-list-row').getByRole('link', { name: title })).toBeVisible()
    expect(await page.evaluate(() => scrollY)).toBe(0)
  }
  expect((await page.request.delete(`/api/courses/${courseId}`, { headers })).ok()).toBe(true)
})

test('menus respect roles, short viewports, scrolling and Escape inside a mobile drawer', async ({ page, accounts, browser }) => {
  await signIn(page, accounts.author)
  const courseId = await createCourse(page.request, 'Общая библиотека', 'shared')
  const members = `/api/courses/${courseId}/members`
  const title = 'Обработка исключений'
  const { id } = await (await page.request.post('/api/notes', { headers, data: { courseId, title } })).json()
  const guest = await browser.newPage({ baseURL: process.env.TEST_BASE_URL, viewport: { width: 390, height: 844 }, hasTouch: true })
  try {
    expect((await page.request.post(members, { headers, data: { email: accounts.reader.email, role: 'viewer' } })).ok()).toBe(true)
    await signIn(guest, accounts.reader)
    await guest.goto('/notes/' + id)
    await guest.getByLabel('Действия заметки', { exact: true }).tap()
    const menu = await checkMenu(guest)
    await expect(menu.getByRole('link')).toHaveCount(2)
    await expect(menu.getByRole('button')).toHaveCount(0)
    await expect(menu).not.toContainText(/Редактировать|Переместить|Удалить/)
    await guest.locator('h1').tap({ position: { x: 10, y: 12 } })
    await expect(menu).toHaveCount(0)
    await guest.getByLabel('Открыть навигацию').tap()
    const drawer = guest.getByRole('dialog', { name: 'Навигация' })
    await drawer.getByLabel('Действия: Общая библиотека', { exact: true }).tap()
    await checkMenu(guest)
    await expect(menu).not.toContainText(/Добавить|Переместить|Переименовать|Удалить|Создать/)
    await guest.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(drawer).toBeVisible()
    await guest.keyboard.press('Escape')
    await expect(drawer).toHaveCount(0)
    expect((await page.request.put(members + '/' + accounts.reader.id, { headers, data: { role: 'editor' } })).ok()).toBe(true)
    await guest.reload()
    await guest.getByLabel('Действия заметки', { exact: true }).tap()
    await checkMenu(guest)
    await expect(menu.getByRole('link', { name: 'Редактировать' })).toBeVisible()
    await expect(menu.getByText('Удалить заметку')).toHaveCount(0)
    await page.goto('/courses/' + courseId)
    await page.setViewportSize({ width: 390, height: 210 })
    const row = page.locator('.note-list-row').filter({ hasText: title })
    await row.click({ button: 'right' })
    const actions = await checkMenu(page)
    await page.keyboard.press('End')
    await expect(actions.getByRole('button', { name: 'Удалить заметку' })).toBeInViewport()
    await page.keyboard.press('Escape')
    await row.getByRole('link', { name: title }).focus()
    await page.keyboard.press('Shift+F10')
    await checkMenu(page)
    await page.mouse.move(1, 1)
    await page.evaluate(() => window.scrollTo(0, scrollY > 0 ? 0 : document.body.scrollHeight))
    await expect(actions).toHaveCount(0)
  } finally {
    await guest.close()
    expect((await page.request.delete(`/api/courses/${courseId}`, { headers })).ok()).toBe(true)
  }
})
