export type NoteDraft = {
  title: string
  markdown: string
  revision: number
  updatedAt?: number
}

const memoryDrafts = new Map<string, NoteDraft>()
const erasedUsers = new Set<string>()
export function erasedUser(userId: string) {
  if (erasedUsers.has(userId)) return true
  try { return !!localStorage.getItem('lecturevault.erased.' + userId) }
  catch { return false }
}
export type DraftLocation = 'browser' | 'tab' | 'editor'

export function readNoteDraft(key: string): NoteDraft | undefined {
  const pending = memoryDrafts.get(key)
  if (pending) return pending
  try {
    const draft = JSON.parse(localStorage.getItem(key) || 'null')
    if (draft && typeof draft.title === 'string' && typeof draft.markdown === 'string' &&
        Number.isSafeInteger(draft.revision) && draft.revision > 0) return draft
  } catch { /* Leave unreadable entries intact. */ }
}

export function writeNoteDraft(key: string, draft: NoteDraft): DraftLocation {
  try {
    const user = key.split('.')[2]
    if (user && erasedUser(user)) {
      clearNoteDraft(key)
      return 'editor'
    }
    localStorage.setItem(key, JSON.stringify(draft))
    memoryDrafts.delete(key)
    return 'browser'
  } catch {
    // Keep existing unsaved work when the fallback reaches capacity.
    if (!memoryDrafts.has(key) && memoryDrafts.size >= 20) return 'editor'
    memoryDrafts.set(key, draft)
    return 'tab'
  }
}

export function clearNoteDraft(key: string) {
  memoryDrafts.delete(key)
  try { localStorage.removeItem(key) } catch { /* The browser copy is inaccessible. */ }
}

export function clearUserMemoryDrafts(userId: string) {
  erasedUsers.add(userId)
  for (const key of memoryDrafts.keys()) if (key.startsWith(`lecturevault.note-draft.${userId}.`)) memoryDrafts.delete(key)
}

export function holdNoteDraft(key: string) {
  let release = () => {}
  const open = new Promise<void>(resolve => { release = resolve })
  if (navigator.locks) void navigator.locks.request(key, () => open).catch(() => {})
  return release
}

export async function removeClosedDraft(key: string, expected: NoteDraft) {
  await navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('Копия открыта в другой вкладке. Закройте её редактор перед удалением.')
    const current = readNoteDraft(key)
    if (current && (current.revision !== expected.revision || current.updatedAt !== expected.updatedAt ||
        current.title !== expected.title || current.markdown !== expected.markdown)) throw new Error('Копия изменилась. Проверьте её перед удалением.')
    clearNoteDraft(key)
  })
}
export function otherNoteDrafts(prefix: string, ownKey: string) {
  const copies: { key: string; draft: NoteDraft }[] = []
  try {
    for (const key of new Set([...Object.keys(localStorage), ...memoryDrafts.keys()])) {
      // Older versions used the prefix itself as the only draft slot.
      if (key === ownKey || (key !== prefix && !key.startsWith(prefix + '.'))) continue
      const draft = readNoteDraft(key)
      if (draft) copies.push({ key, draft })
    }
  } catch { /* The editor can still save to the server. */ }
  return copies.sort((a, b) => (b.draft.updatedAt ?? 0) - (a.draft.updatedAt ?? 0))
}
