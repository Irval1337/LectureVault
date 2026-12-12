import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom'
import { Folder, FolderOpen, BookOpen, Code, FlaskConical, Sigma, Music, Pencil, FileText, ChevronRight, ChevronDown } from 'lucide-react'
import { canDeleteNote, type Course, type Note } from '../data/model'
import type { folderIndex } from '../data/library-index'
import { noteRoute } from '../lib/routes'
import { plural } from '../lib/utils'
import { library, useSession } from '../data/store'
import { Button } from './ui/button'
import { ErrorNotice } from './ui/error-notice'
import { Dialog } from './ui/dialog'
import { ActionMenu, openRowActions } from './ui/action-menu'
import { CategoryDropArea, noteDragType, useNoteMove } from './note-move'

const symbols = {
  folder: [Folder, 'Папка'], book: [BookOpen, 'Книга'], code: [Code, 'Код'],
  science: [FlaskConical, 'Наука'], math: [Sigma, 'Математика'], music: [Music, 'Музыка'],
} as const

function symbolFor(course: Course, path: string) {
  return (path ? course.folderIcons?.[path] : course.icon) || 'folder'
}
export function CourseIcon({ course, path = '', open = false }: { course: Course; path?: string; open?: boolean }) {
  const key = symbolFor(course, path) as keyof typeof symbols
  const Icon = open && key === 'folder' ? FolderOpen : symbols[key]?.[0] || Folder
  return <Icon size={16} aria-hidden="true"/>
}

export function IconPicker({ course, path = '' }: { course: Course; path?: string }) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function choose(id: string) {
    setPending(true)
    try {
      await library.setCourseIcon(course.id, id, path)
      setOpen(false)
    } catch (e) { setError((e as Error).message) }
    finally { setPending(false) }
  }
  return <>
    <button className="edit-category-symbol" onClick={() => { setError(''); setOpen(true) }}><Pencil size={12}/>Сменить значок</button>
    <Dialog open={open} onOpenChange={setOpen} title="Значок категории" description={[course.title,path].filter(Boolean).join(' › ')}>
      <div className="course-symbols">{Object.entries(symbols).map(([id, [Icon, label]]) =>
        <Button variant="outline" key={id} aria-pressed={id === symbolFor(course,path)} disabled={pending} onClick={() => void choose(id)}>
          <Icon size={18}/>{label}
        </Button>)}</div>
      {error && <ErrorNotice message={error}/>}
    </Dialog>
  </>
}

type NoteActionsProps = { note: Note; course: Course; children?: ReactNode; tableRow?: boolean; toolbar?: boolean }

export function NoteExportLinks({ id }: { id: string }) {
  const url = `/api/notes/${id}/export`
  return <>
    <Button asChild variant="ghost" size="sm"><a download href={url}>Скачать Markdown</a></Button>
    <Button asChild variant="ghost" size="sm"><a download href={url + '?format=zip'}>Markdown с файлами (.zip)</a></Button>
  </>
}

export function NoteActions({ note, course, children, tableRow, toolbar }: NoteActionsProps) {
  const mover = useNoteMove()
  const current = [course.id, note.category].filter(Boolean).join('/')
  const [moveOpen, setMoveOpen] = useState(false)
  const [destination, setDestination] = useState(current)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const inputId = useId()
  const navigate = useNavigate()
  const location = useLocation()
  const session = useSession()
  const writable = course.role === 'owner' || course.role === 'editor'
  const destinations = mover.courses.filter(target => mover.canMove(note, target))
  const canMove = destinations.some(target => target.id !== course.id || note.category || target.folders?.length)
  const url = `/notes/${note.id}`

  function chooseCategory() { setDestination(current); setError(''); setMoveOpen(true) }
  async function saveCategory(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    try {
      const [id, ...parts] = destination.split('/')
      const target = destinations.find(item => item.id === id)
      if (!target) throw new Error('Категория назначения недоступна.')
      await mover.move(note, target, parts.join('/'))
      setMoveOpen(false)
    } catch (e) { setError((e as Error).message) }
    finally { setSaving(false) }
  }
  async function deleteNote() {
    if (!window.confirm(`Удалить заметку «${note.title}» из «${[course.title, note.category].filter(Boolean).join(' › ')}»?`)) return
    try {
      await library.deleteNote(note.id)
      if (noteRoute(location.pathname).id === note.id) navigate(folderLink(course.id, note.category))
    } catch (e) { library.reportError(e) }
  }

  const menu = <>
    <ActionMenu label={toolbar ? 'Действия заметки' : `Действия заметки «${note.title}»`}>
      <Button asChild variant="ghost" size="sm"><Link to={url}>Открыть</Link></Button>
      {writable && <Button asChild variant="ghost" size="sm"><Link to={url + '/edit'}>Редактировать</Link></Button>}
      <NoteExportLinks id={note.id}/>
      {canMove && <Button variant="ghost" size="sm" onClick={chooseCategory}>Переместить в категорию</Button>}
      {canDeleteNote(course, note, session.user?.id) && <Button variant="ghost" size="sm" className="danger-action" onClick={() => void deleteNote()}>Удалить заметку</Button>}
    </ActionMenu>
    {moveOpen && <Dialog open={moveOpen} onOpenChange={open => { if (!saving) setMoveOpen(open) }} title="Переместить заметку" description={note.title}>
      <form onSubmit={saveCategory}>
        <label className="field-label" htmlFor={inputId}>Куда переместить</label>
        <select id={inputId} value={destination} onChange={e => setDestination(e.target.value)}>
          <CategoryOptions courses={destinations}/>
        </select>
        {error && <ErrorNotice message={error}/>}
        <div className="dialog-actions"><Button type="button" variant="ghost" disabled={saving} onClick={() => setMoveOpen(false)}>Отмена</Button><Button type="submit" disabled={saving || destination === current}>Переместить</Button></div>
      </form>
    </Dialog>}
  </>
  if (toolbar) return menu

  return <div className={`note-actions-row${tableRow ? ' note-list-row' : ''}`} role={tableRow ? 'row' : undefined}
    draggable={canMove} onDragStart={event => {
      if (!canMove || (event.target as Element).closest('.note-menu-cell, [role=dialog]')) {
        event.preventDefault()
        return
      }
      event.dataTransfer.setData(noteDragType, note.id)
      event.dataTransfer.effectAllowed = 'move'
      mover.setDragged(note)
    }} onDragEnd={() => mover.setDragged(undefined)}
    onContextMenu={event => {
      if ((event.target as Element).closest('[role=dialog]')) return
      event.preventDefault()
      openRowActions(event.currentTarget, { x: event.clientX, y: event.clientY })
    }}
    onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault()
        openRowActions(event.currentTarget)
      }
    }}>
    {children}
    <div className="note-menu-cell" role={tableRow ? 'cell' : undefined}>
      {menu}
    </div>
  </div>
}

export function folderLink(root: string, path = '') {
  return '/courses/' + root + (path ? '?' + new URLSearchParams({folder: path}) : '')
}

export function courseAudience(course: Course) {
  if (course.workspace !== 'shared') return 'Личная'
  return course.role === 'owner' ? 'Общая · вы владелец' :
    'Общая · ' + (course.ownerName || 'другой владелец') + (course.role === 'viewer' ? ' · чтение' : ' · редактирование')
}

export function CategoryOptions({ courses, parentsOnly = false }: { courses: Course[]; parentsOnly?: boolean }) {
  return <>{courses.flatMap(root => ['', ...(root.folders ?? [])].filter(path => !parentsOnly || path.split('/').length < 6).map(path =>
    <option key={root.id + '/' + path} value={root.id + (path ? '/' + path : '')}>
      {[root.title, ...path.split('/').filter(Boolean)].join(' › ')}{(root.workspace === 'shared' || courses.some(c => c !== root && c.title === root.title)) ? ' · ' + courseAudience(root) : ''}
    </option>))}</>
}

export function childFolders(root: Course, parent: string) {
  return (root.folders ?? []).filter(path => path.split('/').slice(0, -1).join('/') === parent)
}

export type CategoryAction = 'rename' | 'remove-level' | 'delete' | 'access'
export type ManageCategory = (course: Course, path: string, action: CategoryAction) => void

export function CategoryMenu({ course, path = '', label, manage, children }: {
  course: Course; path?: string; label: string; manage: ManageCategory; children?: ReactNode
}) {
  const mover = useNoteMove()
  return <ActionMenu label={label}>
    {children}
    {children && <Button size="sm" variant="ghost" onClick={() => manage(course,path,'access')}>Доступ</Button>}
    {course.role === 'owner' && <>
      <Button size="sm" variant="ghost" onClick={() => manage(course,path,'rename')}>Переименовать</Button>
      {mover.canRelocate({ course, path }) &&
        <Button size="sm" variant="ghost" onClick={() => mover.chooseCategory({ course, path })}>Переместить категорию</Button>}
      {path
        ? <Button size="sm" variant="ghost" onClick={() => manage(course,path,'remove-level')}>Объединить с родителем</Button>
        : <Button size="sm" variant="ghost" className="danger-action" onClick={() => manage(course,path,'delete')}>Удалить категорию</Button>}
    </>}
  </ActionMenu>
}

export function DirectoryRow({ course, path = '', count, manage, startNew, addFolder, children }: {
  course: Course; path?: string; count: number; manage: ManageCategory; children?: ReactNode;
  startNew: (id: string, path: string) => void; addFolder: (root: Course, path: string) => void
}) {
  const name = path.split('/').at(-1) || course.title
  return <div className="directory-row">
    <CategoryDropArea course={course} path={path} className="directory-title" onContextMenu={event => {
      event.preventDefault()
      openRowActions(event.currentTarget, {x:event.clientX, y:event.clientY})
    }} onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {event.preventDefault(); openRowActions(event.currentTarget)}
    }}>
      <Link draggable={false} to={folderLink(course.id,path)} aria-describedby={!path && course.workspace === 'shared' ? 'audience-' + course.id : undefined}><span className="folder-symbol"><CourseIcon course={course} path={path}/></span><span className="directory-name">
        <strong>{name}</strong>
        {!path && course.workspace === 'shared' && <small id={'audience-' + course.id} aria-hidden="true" className="shared-label">{courseAudience(course)}</small>}
      </span></Link>
      <span>{plural(count,['заметка','заметки','заметок'])}</span>
      <CategoryMenu label={'Действия: ' + name} course={course} path={path} manage={manage}>
        <Button asChild size="sm" variant="ghost"><Link to={folderLink(course.id,path)}>Открыть категорию</Link></Button>
        {course.role !== 'viewer' && <>
          <Button size="sm" variant="ghost" onClick={() => startNew(course.id,path)}>Добавить заметку</Button>
          {path.split('/').length < 6 && <Button size="sm" variant="ghost" onClick={() => addFolder(course,path)}>Создать подкатегорию</Button>}
        </>}
      </CategoryMenu>
    </CategoryDropArea>
    {children}
  </div>
}

type BranchProps = {
  course: Course; index: ReturnType<typeof folderIndex>; search: string; selected: string; manage: ManageCategory;
  addFolder: (course: Course, parent: string) => void; startNew: (id: string, path: string) => void
}

function FolderBranch({ course, index, search, selected, addFolder, startNew, manage, path }: BranchProps & { path: string }) {
  const location = useLocation()
  const currentBranch = selected === path || selected.startsWith(path + '/')
  const [opened, setOpened] = useState(currentBranch)
  useEffect(() => { if (currentBranch) setOpened(true) }, [currentBranch, selected])
  const [hiddenFor, setHiddenFor] = useState('')
  const expanded = search ? hiddenFor !== search : opened
  const name = path.split('/').at(-1)!
  const current = location.pathname === '/courses/' + course.id && selected === path
  return <div className="folder-branch">
    <CategoryDropArea course={course} path={path} onExpand={() => { setOpened(true); setHiddenFor('') }} className={`course-tree-row ${current ? 'is-current' : ''}`} onContextMenu={event => {
      event.preventDefault()
      openRowActions(event.currentTarget, {x:event.clientX,y:event.clientY})
    }} onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); openRowActions(event.currentTarget) }
    }}>
      <button className="tree-toggle" aria-label={(expanded ? 'Свернуть ' : 'Развернуть ') + name} aria-expanded={expanded} onClick={() => search ? setHiddenFor(expanded ? search : '') : setOpened(!opened)}>{expanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}</button>
      <Link draggable={false} to={folderLink(course.id,path)} className="course-tree-link" aria-current={current ? 'page' : undefined} title={name}><CourseIcon course={course} path={path} open={expanded}/><span>{name}</span></Link>
      <CategoryMenu label={'Действия: ' + name} course={course} path={path} manage={manage}>
        <Button asChild size="sm" variant="ghost"><Link to={folderLink(course.id,path)}>Открыть категорию</Link></Button>
        {course.role !== 'viewer' && <>
          <Button size="sm" variant="ghost" onClick={() => startNew(course.id,path)}>Добавить заметку</Button>
          {path.split('/').length < 6 && <Button size="sm" variant="ghost" onClick={() => addFolder(course,path)}>Создать подкатегорию</Button>}
        </>}
      </CategoryMenu>
    </CategoryDropArea>
    {expanded && <div className="tree-children"><NoteBranches course={course} index={index} search={search} selected={selected} addFolder={addFolder} startNew={startNew} manage={manage} parent={path}/></div>}
  </div>
}

export function NoteBranches(props: BranchProps & { parent?: string }) {
  const { index, course, parent = '' } = props
  const folders = index.children.get(parent) ?? []
  const [limit,setLimit] = useState(50)
  const leaves = index.leaves.get(parent) ?? []
  return <>{folders.map(path => <FolderBranch key={path} {...props} path={path}/>)}
    {leaves.slice(0,limit).map(note => <NoteActions key={note.id} note={note} course={course}>
      <NavLink draggable={false} title={note.title} to={'/notes/' + note.id}><FileText size={13}/><span>{note.title}</span></NavLink>
    </NoteActions>)}
    {leaves.length > limit && <Button variant="ghost" size="sm" onClick={() => setLimit(size => size+50)}>Ещё заметки</Button>}
    {!leaves.length && !folders.length && <span className="tree-empty-note">Пусто</span>}
  </>
}
