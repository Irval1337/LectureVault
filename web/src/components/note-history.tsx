import { Loading } from './ui/loading'
import { useEffect, useId, useMemo, useState } from 'react'
import { api } from '../data/api'
import { QuartzArticle } from './reader'
import { noteDiff, type NoteText } from '../lib/note-diff'
import { TabBar } from './ui/tab-bar'
import { Button } from './ui/button'
import { ErrorNotice } from './ui/error-notice'
import { Dialog } from './ui/dialog'

type Revision = { revision: number; title: string; updatedAt: number; editor?: string | null }
type History = { revision: number; versions: Revision[] }
type SavedNote = NoteText & { revision: number }
type View = 'preview' | 'changes'
const changedAt = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })

function DiffLines({ lines }: { lines: string[] }) {
  return lines.map((line, index) => {
    const sign = line[0]
    if (sign === '\\') return <div key={index} className="diff-info">Нет переноса в конце файла</div>
    const kind = sign === '+' ? 'added' : sign === '-' ? 'removed' : 'context'
    return <div key={index} className={'diff-line ' + kind}><span>{sign}</span><code>{line.slice(1)}</code></div>
  })
}

function Changes({ previous, current }: { previous: NoteText; current: SavedNote }) {
  const { title, hunks } = useMemo(() => noteDiff(previous, current), [previous, current])
  return <div className="note-changes">
    {title.length > 0 && <><div className="diff-info">Название</div><DiffLines lines={title} /></>}
    {hunks?.map(hunk => <div key={hunk.oldStart}>
      <div className="diff-info">{hunk.oldStart === hunk.newStart ? `Со строки ${hunk.oldStart}` : `Строка ${hunk.oldStart} → ${hunk.newStart}`}</div>
      <DiffLines lines={hunk.lines} />
    </div>)}
    {!hunks && <p className="diff-info">Слишком много изменений для построчного сравнения. Полный текст доступен во вкладке «Версия».</p>}
    {!title.length && hunks?.length === 0 && <p className="diff-info">Версии совпадают.</p>}
  </div>
}

export function NoteHistory({ noteId, saved, onClose, onRestore }: {
  saved: SavedNote
  noteId: string; onClose: () => void; onRestore: (version: number, revision: number) => Promise<void>
}) {
  const inputId = useId()
  const [history, setHistory] = useState<History>()
  const [selected, setSelected] = useState<Revision>()
  const [preview, setPreview] = useState<NoteText>()
  const [view, setView] = useState<View>('preview')
  const [current, setCurrent] = useState(saved)
  const [comparisonError, setComparisonError] = useState('')
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState('')
  const endpoint = `/notes/${noteId}/revisions`

  useEffect(() => {
    let active = true
    void api<History>(endpoint).then(result => {
      if (active) {
        setHistory(result)
        setSelected(result.versions[0])
      }
    }).catch(error => { if (active) setError((error as Error).message) })
    return () => { active = false }
  }, [endpoint])

  useEffect(() => {
    if (!selected) return
    let active = true
    void api<NoteText>(`${endpoint}/${selected.revision}`).then(result => {
      if (active) setPreview(result)
    }).catch(error => { if (active) setError((error as Error).message) })
    return () => { active = false }
  }, [endpoint, selected])

  useEffect(() => {
    if (view !== 'changes' || !history || current.revision === history.revision) return
    let active = true
    setComparisonError('')
    void api<SavedNote>(`/notes/${noteId}`).then(result => {
      if (!active) return
      if (result.revision === history.revision) setCurrent(result)
      else setComparisonError('Заметка изменилась. Откройте историю заново.')
    }).catch(error => { if (active) setComparisonError((error as Error).message) })
    return () => { active = false }
  }, [noteId, history, view, current.revision])

  async function restore() {
    if (!selected || !history || !preview || restoring) return
    setRestoring(true)
    setError('')
    try { await onRestore(selected.revision, history.revision) }
    catch (error) { setError((error as Error).message) }
    finally { setRestoring(false) }
  }

  return <Dialog open onOpenChange={open => { if (!open && !restoring) onClose() }} className="note-history"
    title="История версий" description="">
    {!history && !error && <Loading />}
    {history?.versions.length === 0 && <p className="field-hint">У заметки пока нет предыдущих версий.</p>}
    {history && selected && <>
      <label className="field-label" htmlFor={inputId}>Версия заметки</label>
      <select id={inputId} value={selected.revision} disabled={restoring} onChange={event => {
        setPreview(undefined)
        setError('')
        setSelected(history.versions.find(item => item.revision === Number(event.target.value)))
      }}>
        {history.versions.map(item => <option key={item.revision} value={item.revision}>
          {item.revision} · {item.title} · {changedAt.format(item.updatedAt)}{item.editor ? ` · ${item.editor}` : ''}
        </option>)}
      </select>
      <div className="history-tabs">
        <TabBar<View> value={view} onValueChange={setView} label="Просмотр версии" panelId="history-content"
          items={[{value: 'preview', label: 'Версия'}, {value: 'changes', label: 'Изменения'}]} />
        {view === 'changes' && <span>Версия {selected.revision} → Текущая ({history.revision})</span>}
      </div>
      <div id="history-content" role="tabpanel" aria-labelledby={'history-content-' + view + '-tab'}>
        {preview ? <section key={view + selected.revision} className="note-history-preview" aria-label={view === 'preview' ? 'Содержимое версии' : 'Изменения в заметке'} tabIndex={0}>
          {view === 'preview' ? <>
            <h3>{preview.title}</h3>
            {preview.markdown ? <QuartzArticle preview title={preview.title} markdown={preview.markdown} /> : <p className="field-hint">Текст заметки пуст.</p>}
          </> : comparisonError ? <ErrorNotice message={comparisonError}/>
            : current.revision === history.revision ? <Changes previous={preview} current={current} /> : <Loading />}
        </section> : !error && <Loading />}
      </div>
    </>}
    {error && <ErrorNotice message={error}/>}
    <div className="dialog-actions">
      <Button variant="outline" disabled={restoring} onClick={onClose}>Отмена</Button>
      {selected && <Button disabled={!preview || restoring} onClick={() => void restore()}>{restoring ? 'Восстанавливаем…' : 'Восстановить версию'}</Button>}
    </div>
  </Dialog>
}
