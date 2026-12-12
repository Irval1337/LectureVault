import { structuredPatch } from 'diff'

export type NoteText = { title: string; markdown: string }

export function noteDiff(previous: NoteText, current: NoteText) {
  const title = previous.title === current.title ? [] : ['-' + previous.title, '+' + current.title]
  // Bound both the number of comparisons and the cost of tokenizing very dense notes.
  const dense = (text: string) => text.length > 50_000 && text.split('\n', 50_001).length > 50_000
  if (previous.markdown === current.markdown) return { title, hunks: [] }
  if (dense(previous.markdown) || dense(current.markdown)) return { title, hunks: undefined }
  const patch = structuredPatch('', '', previous.markdown, current.markdown, undefined, undefined, {
    context: 2, maxEditLength: 1000, timeout: 100, stripTrailingCr: true,
  })
  return { title, hunks: patch?.hunks }
}
