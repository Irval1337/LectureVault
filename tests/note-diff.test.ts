import { expect, it } from 'vitest'
import { noteDiff } from '../web/src/lib/note-diff'

it('compares the selected version to the saved title and Markdown including tasks and code', () => {
  const old = { title: 'План', markdown: '- [ ] Задача\n\n```js\nfoo()\n```\n' }
  const next = { title: 'Готово', markdown: '- [x] Задача\n\n```js\nbar()\n```\n' }
  const diff = noteDiff(old, next)
  expect(diff.title).toEqual(['-План', '+Готово'])
  expect(diff.hunks?.[0].lines).toEqual(['-- [ ] Задача', '+- [x] Задача', ' ', ' ```js', '-foo()', '+bar()', ' ```'])
  expect(noteDiff(next, next)).toEqual({ title: [], hunks: [] })
})

it('bounds diff work on large or entirely rewritten documents', () => {
  const old = { title: 'Заметка', markdown: 'old\n'.repeat(1010) }
  expect(noteDiff(old, { ...old, markdown: 'new\n'.repeat(1010) }).hunks).toBeUndefined()
  expect(noteDiff(old, { ...old, markdown: '\n'.repeat(100000) }).hunks).toBeUndefined()
})
