import type { Course, Note } from './model'

export function groupNotes(notes: Note[]) {
  const grouped = new Map<string, Note[]>()
  for (const note of notes) {
    if (!grouped.has(note.courseId)) grouped.set(note.courseId, [])
    grouped.get(note.courseId)!.push(note)
  }
  return grouped
}

function parentOf(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

// Build once per course and query, then use the same maps at every level of the tree.
export function folderIndex(course: Course, notes: Note[], search = '') {
  const leaves = new Map<string, Note[]>()
  const counts = new Map<string, number>()
  const children = new Map<string, string[]>()
  const visible = new Set<string>()
  const query = search.toLocaleLowerCase()
  for (const note of notes) {
    const path = note.category || ''
    if (!leaves.has(path)) leaves.set(path, [])
    leaves.get(path)!.push(note)
    for (let folder = path; folder; folder = parentOf(folder)) {
      counts.set(folder, (counts.get(folder) ?? 0) + 1)
    }
  }
  if (query) {
    for (const path of course.folders ?? []) {
      if (!(course.title + '/' + path).toLocaleLowerCase().includes(query)) continue
      for (let folder = path; folder; folder = parentOf(folder)) visible.add(folder)
    }
  }
  for (const path of course.folders ?? []) {
    if (query && !visible.has(path) && !counts.has(path)) continue
    const parent = parentOf(path)
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent)!.push(path)
  }
  return { leaves, counts, children }
}
