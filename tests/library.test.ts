import { describe, expect, it, vi } from 'vitest'
import { canDeleteNote, isActive, isQueued, reuseMaterialsUrl, type Course, type Note, type Job } from '../web/src/data/model'
import { groupNotes, folderIndex } from '../web/src/data/library-index'
import { noteRoute } from '../web/src/lib/routes'
import { formatDate } from '../web/src/lib/utils'
import { readNoteDraft, writeNoteDraft } from '../web/src/data/note-drafts'

const course: Course = {id:'root', title:'Вводный курс', role:'owner', workspace:'shared', createdAt:0,
  folders:['Проект', 'Проект/Протоколы', 'Проект/Пусто', 'Проектирование']}
const note: Note = {id:'n', title:'Итоги', courseId:course.id, category:'Проект/Протоколы', markdown:'текст', createdAt:0, createdBy:'user'}

describe('current library and editor', () => {
  it('counts exact folder components, keeps empty matches and groups only the requested course', () => {
    const notes = groupNotes([note, {...note,id:'other',courseId:'other'}, {...note,id:'root-note',category:''}])
    const index = folderIndex(course, notes.get(course.id)!)
    expect(index.children.get('')).toEqual(['Проект','Проектирование'])
    expect(index.counts.get('Проект')).toBe(1)
    expect(index.leaves.get('Проект/Протоколы')).toEqual([note])
    expect(index.leaves.get('')?.map(item => item.id)).toEqual(['root-note'])
    const empty = folderIndex(course, [], 'ПУСТО')
    expect(empty.children.get('')).toEqual(['Проект'])
    expect(empty.children.get('Проект')).toEqual(['Проект/Пусто'])
    const match = folderIndex(course, [note], 'Итоги')
    expect(match.children.get('Проект')).toEqual(['Проект/Протоколы'])
  })

  it('preserves selected materials and exact category on reuse', () => {
    const query = new URL(reuseMaterialsUrl({id:'j', courseId:course.id, category:'Семестр/А & Б'}), 'https://example.test')
    expect(Object.fromEntries(query.searchParams)).toEqual({fromJob:'j',course:'root',folder:'Семестр/А & Б'})
    expect(isQueued({status:'waiting_generation'} as Job)).toBe(true)
    expect(isActive({status:'waiting_generation'} as Job)).toBe(false)
    expect(isActive({status:'preparing'} as Job)).toBe(true)
  })

  it('uses the owner and author rules for deletion', () => {
    expect(canDeleteNote(course, note, 'owner')).toBe(true)
    expect(canDeleteNote({...course, role:'editor'}, note, 'other')).toBe(false)
    expect(canDeleteNote({...course, role:'editor'}, note, 'user')).toBe(true)
    expect(canDeleteNote({...course, role:'viewer'}, note, 'user')).toBe(false)
  })

  it('resolves trailing slashes consistently for the route and cache', () => {
    expect(noteRoute('/notes/id/')).toEqual({id:'id',editing:false})
    expect(noteRoute('/notes/id/edit/')).toEqual({id:'id',editing:true})
    expect(noteRoute('/notes/id/other').id).toBeUndefined()
  })

  it('does not repopulate drafts after another tab deletes the account', () => {
    const draft = {title:'Текст',markdown:'Последний символ',revision:2}
    const key = 'lecturevault.note-draft.owner.n.tab'
    const storage = new Map<string,string>()
    vi.stubGlobal('localStorage', {
      getItem:(k:string) => storage.get(k), setItem:(k:string,v:string) => storage.set(k,v), removeItem:(k:string) => storage.delete(k),
    })
    try {
      expect(writeNoteDraft(key,draft)).toBe('browser')
      storage.set('lecturevault.erased.owner', '1')
      writeNoteDraft(key,draft)
      expect(readNoteDraft(key)).toBeUndefined()
    } finally { vi.unstubAllGlobals() }
  })

  it('includes the year on older dates', () => {
    const last = new Date().getFullYear()-1
    expect(formatDate(new Date(last,0,1).getTime())).toContain(String(last))
  })
})
