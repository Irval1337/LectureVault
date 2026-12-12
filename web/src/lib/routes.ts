import { matchPath } from 'react-router-dom'

export const notePath = '/notes/:id'
export const editorPath = notePath + '/edit'

export function noteRoute(pathname: string) {
  const edit = matchPath(editorPath, pathname)
  const match = edit ?? matchPath(notePath, pathname)
  return { id: match?.params.id, editing: !!edit }
}
