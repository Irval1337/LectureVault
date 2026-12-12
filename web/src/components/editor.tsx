import { Loading } from './ui/loading'
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { isLight, subscribeTheme } from './theme'
import { setCodeMirrorTheme } from '@milkdown/crepe/feature/code-mirror'
import { oneDark } from '@codemirror/theme-one-dark'
import { Crepe } from '@milkdown/crepe'
import { editorViewCtx, editorViewOptionsCtx, prosePluginsCtx } from '@milkdown/kit/core'
import { EditorView as CodeView, ViewPlugin } from '@codemirror/view'
import { tableBlockConfig, type RenderType } from '@milkdown/kit/component/table-block'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, TextSelection } from '@milkdown/kit/prose/state'
import '@milkdown/crepe/theme/common/style.css'
import '@milkdown/crepe/theme/frame-dark.css'
import type { EditorView } from '@milkdown/kit/prose/view'
import { preserveImageMetadata, blockDragPreview, pictureDetails, sizedPicture } from './editor-blocks'
import { editorPictureSizes } from './editor-picture-size'
import { tableInsertionTools } from './editor-table'
import { ActionMenu } from './ui/action-menu'
import './editor-polish.css'
import { ArrowLeft, ChevronDown, History, Save } from 'lucide-react'
import { library, useSession } from '../data/store'
import { ApiError } from '../data/api'
import type { Note } from '../data/model'
import { clearNoteDraft, holdNoteDraft, otherNoteDrafts, readNoteDraft, removeClosedDraft, writeNoteDraft, type DraftLocation, type NoteDraft } from '../data/note-drafts'
import { downloadText } from '../lib/utils'
import { Button } from './ui/button'
import { ErrorNotice } from './ui/error-notice'
import { TabBar } from './ui/tab-bar'
import { NoteHistory } from './note-history'

const SourceEditor = lazy(() => import('./source-editor').then(mod => ({default: mod.SourceEditor})))

// Crepe also mounts CodeMirror for read-only previews. Give overflowing code a
// keyboard scroll target even when the nested editor itself is outside the tab order.
const scrollableCode = ViewPlugin.define(view => {
  const scroller = view.scrollDOM
  const mark = (overflows: boolean) => {
    if (overflows) {
      scroller.tabIndex = 0
      scroller.setAttribute('role', 'region')
      scroller.setAttribute('aria-label', 'Код с горизонтальной прокруткой')
    } else {
      scroller.removeAttribute('tabindex')
      scroller.removeAttribute('role')
      scroller.removeAttribute('aria-label')
    }
  }
  const measure = {read: () => scroller.scrollWidth > scroller.clientWidth + 1, write: mark}
  const update = () => view.requestMeasure(measure)
  const observer = new ResizeObserver(update)
  observer.observe(scroller)
  observer.observe(view.contentDOM)
  return {
    update,
    destroy: () => observer.disconnect(),
  }
})

const formatLabels: Record<string, string> = {
  bold: 'Полужирный', italic: 'Курсив', strikethrough: 'Зачёркнутый', code: 'Строчный код',
  'bullet-list': 'Маркированный список', 'ordered-list': 'Нумерованный список', 'task-list': 'Список задач',
  link: 'Ссылка', image: 'Изображение', table: 'Таблица', 'code-block': 'Блок кода', math: 'Формула',
  quote: 'Цитата', hr: 'Горизонтальная черта',
}

const tableLabels: Record<RenderType, string> = {
  add_row: 'Добавить строку', add_col: 'Добавить столбец', delete_row: 'Удалить строку', delete_col: 'Удалить столбец',
  align_col_left: 'По левому краю', align_col_center: 'По центру', align_col_right: 'По правому краю',
  col_drag_handle: 'Переместить столбец', row_drag_handle: 'Переместить строку',
}

function labelledIcon(icon: string, label: string) {
  return `<span title="${label}">${icon}<span class="sr-only">${label}</span></span>`
}

// Crepe inserts a Vue mount div between each HTML list and its native li.
function exposeListItems(editor: HTMLElement) {
  const selector = 'div.milkdown-list-item-block, div.milkdown-list-item-block > li'
  const markItem = (element: Element) => element.setAttribute('role', element.tagName === 'LI' ? 'presentation' : 'listitem')
  const mark = (element: Element) => {
    if (element.matches(selector)) markItem(element)
    element.querySelectorAll(selector).forEach(markItem)
  }
  mark(editor)
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof Element) mark(node)
    }
  })
  observer.observe(editor, { childList: true, subtree: true })
  return observer
}

function CrepeEditor({ initial, noteId, settingsSlot, onChange, onReady, onError }: { settingsSlot: HTMLElement | null; initial: string; noteId: string; onChange: (markdown: string) => void; onReady: (read: () => string) => void; onError: (message: string, code?: string) => void }) {
  const [formatOpen, setFormatOpen] = useState(false)
  const editor = useRef<EditorView | null>(null)
  const [pictureCount, setPictureCount] = useState(0)
  const [percent, setPercent] = useState('75')
  const toolbarId = useId()
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef({ onChange, onReady, onError })
  callbacks.current = { onChange, onReady, onError }
  useEffect(() => {
    let disposed = false
    let ready = false
    let stopTheme: (() => void) | undefined
    let initialDoc: ProseNode | undefined
    let lastDoc: ProseNode | undefined
    let listObserver: MutationObserver | undefined
    const upload = (file: File) => library.uploadImage(noteId, file).catch(error => {
      callbacks.current.onError((error as Error).message, error instanceof ApiError ? error.code : undefined)
      throw error
    })
    const crepe = new Crepe({ root: host.current, defaultValue: initial, features: { [Crepe.Feature.AI]: false, [Crepe.Feature.TopBar]: true }, featureConfigs: {
      [Crepe.Feature.BlockEdit]: {
        textGroup: { label: 'Текст', text: {label:'Текст'}, quote:{label:'Цитата'}, divider:{label:'Разделитель'},
          h1:{label:'Заголовок 1'}, h2:{label:'Заголовок 2'}, h3:{label:'Заголовок 3'},
          h4:{label:'Заголовок 4'}, h5:{label:'Заголовок 5'}, h6:{label:'Заголовок 6'} },
        listGroup: { label:'Списки', bulletList:{label:'Маркированный список'}, orderedList:{label:'Нумерованный список'}, taskList:{label:'Список задач'} },
        advancedGroup: { label:'Вставка', image:{label:'Изображение'}, codeBlock:{label:'Блок кода'}, table:{label:'Таблица'}, math:{label:'Формула'} },
      },
      [Crepe.Feature.TopBar]: {
        headingOptions: [{ level: null, label: 'Текст' }, ...[1, 2, 3, 4, 5, 6].map(level => ({ level, label: `Заголовок ${level}` }))],
        buildTopBar: builder => {
          for (const group of builder.build()) {
            for (const item of group.items) {
              const label = formatLabels[item.key]
              if (label) item.icon = labelledIcon(item.icon, label)
            }
          }
        },
      },
      [Crepe.Feature.CodeMirror]: { extensions: [scrollableCode, CodeView.contentAttributes.of({ 'aria-label': 'Исходный текст блока' })], previewOnlyByDefault: true, previewLabel: 'Формула', previewToggleText: previewOnly => previewOnly ? 'Изменить' : 'Скрыть исходник', copyText: 'Скопировать', searchPlaceholder: 'Язык кода', noResultText: 'Язык не найден' },
      [Crepe.Feature.Placeholder]: { text: 'Начните писать или введите / для выбора блока', mode: 'doc' },
      [Crepe.Feature.Latex]: { katexOptions: { trust: false, strict: 'ignore' }, inlineEditConfirm: 'Применить' },
      [Crepe.Feature.ImageBlock]: { onUpload: upload, inlineOnUpload: upload, blockOnUpload: upload, proxyDomURL: url => /^\/api\/assets\/[a-f0-9-]{36}(?:\/slides\/[1-9]\d{0,2}\.jpg)?$/.test(url) || url === '/demo-replication.svg' ? url : '/missing-image.svg', blockUploadButton: 'Загрузить изображение', inlineUploadButton: 'Загрузить', blockCaptionPlaceholderText: 'Подпись изображения' },
      [Crepe.Feature.Toolbar]: { boldLabel: 'Полужирный', italicLabel: 'Курсив', codeLabel: 'Код', linkLabel: 'Ссылка', latexLabel: 'Формула', strikethroughLabel: 'Зачёркнутый' },
    } })
    crepe.editor.config(ctx => {
      preserveImageMetadata(ctx)
      ctx.update(prosePluginsCtx, plugins => [...plugins, tableInsertionTools, new Plugin({
        view(view) {
          editor.current = view
          const stopPreview = blockDragPreview(view)
          const sizing = editorPictureSizes(view)
          const update = (current: EditorView, previous?: typeof current.state) => {
            if (previous?.doc === current.state.doc) return
            sizing.schedule()
            let count = 0
            current.state.doc.descendants(node => { if (pictureDetails(node)) count++ })
            setPictureCount(count)
          }
          update(view)
          return { update, destroy() {
            if (editor.current === view) editor.current = null
            stopPreview()
            sizing.destroy()
          } }
        },
      })])
      ctx.update(editorViewOptionsCtx, options => ({
        ...options, attributes: { 'aria-label': 'Текст заметки', 'aria-multiline': 'true' },
        handleDOMEvents: {
          ...options.handleDOMEvents,
          blur(view, event) {
            // Keyboard focus can reach the toolbar before selectionchange has
            // committed a freshly selected text range to ProseMirror.
            const range = view.dom.ownerDocument.getSelection()
            if (event.target === view.dom && event.relatedTarget instanceof Element && event.relatedTarget.closest('.milkdown-top-bar') &&
                range && !range.isCollapsed && range.anchorNode?.nodeType === Node.TEXT_NODE && range.focusNode?.nodeType === Node.TEXT_NODE &&
                view.dom.contains(range.anchorNode) && view.dom.contains(range.focusNode)) {
              const anchor = view.posAtDOM(range.anchorNode, range.anchorOffset)
              const head = view.posAtDOM(range.focusNode, range.focusOffset)
              const selection = TextSelection.between(view.state.doc.resolve(anchor), view.state.doc.resolve(head))
              if (!view.state.selection.eq(selection)) view.dispatch(view.state.tr.setSelection(selection))
            }
            return false
          },
        },
      }))
      ctx.update(tableBlockConfig.key, config => ({
        ...config, renderButton: action => labelledIcon(config.renderButton(action), tableLabels[action]),
      }))
    })
    // A focus change or a title edit must not normalize untouched source Markdown.
    const read = () => crepe.editor.action(ctx => initialDoc?.eq(ctx.get(editorViewCtx).state.doc)) ? initial : crepe.getMarkdown()
    crepe.on(listener => listener.blur(() => {
      if (ready && !disposed) callbacks.current.onChange(read())
    }).updated((_ctx, doc) => {
      if (!ready || disposed || lastDoc?.eq(doc)) return
      lastDoc = doc
      callbacks.current.onChange(read())
    }))
    const created = crepe.create().then(() => {
      if (disposed) return
      const theme = () => crepe.editor.action(setCodeMirrorTheme(isLight() ? [] : oneDark))
      theme(); stopTheme = subscribeTheme(theme)
      const view = crepe.editor.action(ctx => ctx.get(editorViewCtx))
      host.current?.querySelector('.milkdown-top-bar')?.setAttribute('id', toolbarId)
      // Let Milkdown append its editable paragraph after a final code block,
      // table or list before taking the snapshot used to detect user edits.
      view.dispatch(view.state.tr.setMeta('addToHistory', false))
      listObserver = exposeListItems(view.dom)
      lastDoc = view.state.doc
      initialDoc = lastDoc
      ready = true; callbacks.current.onReady(read)
    }).catch(error => { if (!disposed) callbacks.current.onError(`Не удалось открыть редактор: ${(error as Error).message}`) })
    return () => { disposed = true; ready = false; listObserver?.disconnect(); stopTheme?.(); void created.then(() => crepe.destroy()) }
  }, [initial, noteId])
  function resizePictures() {
    const view = editor.current
    if (!view) return
    const transaction = view.state.tr
    view.state.doc.descendants((node, pos) => {
      const details = pictureDetails(node)
      if (!details) return
      if (details.ratio !== Number(percent) / 100)
        transaction.setNodeMarkup(pos, undefined, sizedPicture(node, Number(percent) / 100))
    })
    if (transaction.docChanged) view.dispatch(transaction)
  }
  // Crepe handles these controls on pointerdown to preserve the document selection.
  // Forward the native click generated by keyboard and assistive activation.
  return <div className={`visual-editor ${formatOpen ? 'format-open' : ''}`}>
    <button type="button" className="mobile-format-toggle" aria-expanded={formatOpen} aria-controls={toolbarId} onClick={() => setFormatOpen(!formatOpen)}>Форматирование<ChevronDown size={15}/></button>
    {settingsSlot && pictureCount > 0 && createPortal(<ActionMenu label="Настройки редактора">
      <div className="editor-image-settings">
        <label>Размер всех иллюстраций<select value={percent} onChange={event => setPercent(event.target.value)}>
          {[25, 50, 75, 100].map(size => <option key={size} value={size}>{size}%</option>)}
        </select></label>
        <Button size="sm" variant="outline" onClick={resizePictures}>Применить ко всем</Button>
      </div>
    </ActionMenu>, settingsSlot)}
    <div className="crepe-host" ref={host} onClick={event => {
    if (event.detail !== 0 || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('.milkdown-top-bar button')
    button?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
  }} onKeyDown={event => {
    if (event.key !== 'Escape') return
    const selector = host.current?.querySelector('.top-bar-heading-selector:has(.top-bar-heading-dropdown)')
    const trigger = selector?.querySelector<HTMLButtonElement>('.top-bar-heading-button')
    if (trigger) { trigger.click(); trigger.focus() }
  }} /></div>
}

// An editor reopened during its previous save must initialize against the committed
// revision and the reconciled browser draft, even if the user switched routes.
const pendingSaves = new Map<string, Promise<void>>()
// Duplicated tabs may inherit sessionStorage. A live document owns its writer.
const draftWriter = crypto.randomUUID()
type EditorProps = { note: Note; canEdit: boolean; ownsCourse: boolean }

export default function NoteEditor(props: EditorProps) {
  const session = useSession()
  const prefix = `lecturevault.note-draft.${session.user?.id}.${props.note.id}`
  const draftKey = `${prefix}.${draftWriter}`
  const [pending, setPending] = useState(() => pendingSaves.get(draftKey))
  useEffect(() => {
    let mounted = true
    void pending?.then(() => { if (mounted) setPending(undefined) })
    return () => { mounted = false }
  }, [pending])
  if (pending) return <Loading label="Сохранение заметки" />
  if (!props.canEdit) return <ReadOnlyNote note={props.note} prefix={prefix}/>
  return <EditableNote {...props} prefix={prefix} draftKey={draftKey} />
}

function ReadOnlyNote({ note, prefix }: {note: Note; prefix: string}) {
  const [copies, setCopies] = useState<ReturnType<typeof otherNoteDrafts>>([])
  const [error, setError] = useState('')
  useEffect(() => {
    const refresh = () => setCopies(otherNoteDrafts(prefix, ''))
    refresh()
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [prefix])
  return <div className="quiet-empty"><h1>Только чтение</h1>
    <p>Попросите владельца категории дать вам права на редактирование.</p>
    {copies.map(({key,draft}) => <section key={key}>
      <p>Локальный черновик «{draft.title}» остался на устройстве.</p>
      <Button variant="outline" onClick={() => downloadText(draft.markdown, draft.title + '.md')}>Скачать черновик</Button>
      <Button variant="ghost" onClick={async () => {
        if (!window.confirm('Удалить копию с этого устройства?')) return
        try {
          if (navigator.locks) await removeClosedDraft(key,draft)
          else clearNoteDraft(key)
          setCopies(otherNoteDrafts(prefix, ''))
        } catch (e) { setError((e as Error).message) }
      }}>Удалить копию</Button>
    </section>)}
    {error && <ErrorNotice message={error}/>}
    <Link to={`/notes/${note.id}`}>К заметке</Link>
  </div>
}

function EditableNote({ note, canEdit, ownsCourse, prefix, draftKey: key }: EditorProps & { prefix: string; draftKey: string }) {
  const [original] = useState(() => readNoteDraft(key) ?? { title: note.title, markdown: note.markdown, revision: note.revision ?? 1 })
  const [copies, setCopies] = useState(() => otherNoteDrafts(prefix, key))
  const [copyError, setCopyError] = useState('')
  useEffect(() => {
    const release = holdNoteDraft(key)
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === prefix || event.key.startsWith(prefix + '.')) setCopies(otherNoteDrafts(prefix, key))
    }
    window.addEventListener('storage', changed)
    return () => {
      window.removeEventListener('storage', changed)
      const pending = pendingSaves.get(key)
      if (pending) void pending.then(release)
      else release()
    }
  }, [prefix, key])
  const [title, setTitle] = useState(original.title)
  const [markdown, setMarkdown] = useState(original.markdown)
  const [revision, setRevision] = useState(original.revision)
  const [ready, setReady] = useState(false)
  const [mode, setMode] = useState<'visual' | 'source'>('visual')
  const [editorInitial, setEditorInitial] = useState(original.markdown)
  const [editorVersion, setEditorVersion] = useState(0)
  const [settingsSlot, setSettingsSlot] = useState<HTMLDivElement | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<{ message: string; code?: string }>({ message: '' })
  const { message: error } = failure
  const setError = (message: string, code?: string) => setFailure({ message, code })
  const [conflict, setConflict] = useState(original.revision !== note.revision)
  const [mergeBase, setMergeBase] = useState<Note>()
  const [draftLocation, setDraftLocation] = useState<DraftLocation>('browser')
  const [saved, setSaved] = useState({ title: note.title, markdown: note.markdown })
  // Both editors batch change events. Read its current document when
  // saving or switching modes so a quick click never drops the latest edit.
  const readEditor = useRef<(() => string) | undefined>(undefined)
  const savingNow = useRef(false)
  const dirty = title !== saved.title || markdown !== saved.markdown
  const lastWritten = useRef<(NoteDraft & {key:string}) | undefined>(undefined)
  const remember = (value = markdown) => {
    if (savingNow.current || title !== saved.title || value !== saved.markdown) {
      const previous = lastWritten.current
      if (previous?.key === key && previous.title === title && previous.markdown === value && previous.revision === revision) return
      lastWritten.current = {key, title, markdown: value, revision}
      setDraftLocation(writeNoteDraft(key, { title, markdown: value, revision, updatedAt: Date.now() }))
    } else {
      lastWritten.current = undefined
      clearNoteDraft(key); setDraftLocation('browser')
    }
  }
  useEffect(() => { remember() }, [key, title, markdown, revision, dirty])
  const runSave = async (action: () => Promise<void>) => {
    savingNow.current = true
    let finishSave!: () => void
    pendingSaves.set(key, new Promise<void>(resolve => { finishSave = resolve }))
    setSaving(true); setError(''); setConflict(false)
    try { await action() }
    finally {
      savingNow.current = false; setSaving(false)
      pendingSaves.delete(key); finishSave()
    }
  }
  const save = async () => {
    if (!canEdit || savingNow.current || !ready || historyOpen) return
    if (!title.trim()) { setError('Введите название заметки.'); return }
    await runSave(async () => {
      try {
        const current = readEditor.current?.() ?? markdown
        setMarkdown(current)
        const result = await library.saveNote(note.id, title.trim(), current, mergeBase?.revision ?? revision)
        setMergeBase(undefined)
        setRevision(result.revision!)
        setTitle(latestTitle => latestTitle === title ? result.title : latestTitle)
        setSaved({ title: result.title, markdown: result.markdown })
        // Navigation and further edits are allowed while the server is saving.
        // Advance only the submitted draft's base revision, retaining subsequent edits.
        lastWritten.current = undefined
        const draft = readNoteDraft(key)
        if (draft?.revision === revision) {
          if (draft.title === title && draft.markdown === current) clearNoteDraft(key)
          else setDraftLocation(writeNoteDraft(key, { ...draft, revision: result.revision! }))
        }
      } catch (error) {
        setError((error as Error).message)
        if (error instanceof ApiError && error.status === 409) { setMergeBase(undefined); setConflict(true) }
      }
    })
  }
  const showSavedVersion = (current: Note) => {
    readEditor.current = undefined
    setReady(false); setTitle(current.title); setMarkdown(current.markdown); setEditorInitial(current.markdown)
    setRevision(current.revision!); setSaved({ title: current.title, markdown: current.markdown }); setConflict(false); setMergeBase(undefined); setError('')
    setEditorVersion(version => version + 1)
  }
  // A poll carries metadata only. Never replace unsubmitted or debounced visual edits.
  const newer = (note.serverRevision ?? note.revision ?? 0) > revision
  const readCurrent = () => readEditor.current?.() ?? markdown
  const clean = useRef(false)
  clean.current = !dirty && !saving && !historyOpen && !mergeBase && !conflict
  useEffect(() => {
    if (!newer || !ready || saving || historyOpen || mergeBase) return
    if (!clean.current || readCurrent() !== saved.markdown) { setConflict(true); return }
    let cancelled = false
    void library.loadNote(note.id, true).then(current => {
      if (cancelled || !current || (current.revision ?? 0) <= revision) return
      if (clean.current && readCurrent() === saved.markdown) showSavedVersion(current)
      else setConflict(true)
    }).catch(() => { if (!cancelled) setConflict(true) })
    return () => { cancelled = true }
  }, [note.id, newer, ready, saving, historyOpen, dirty, revision, mergeBase])
  const resetToCurrent = async () => {
    try {
      const current = await library.loadNote(note.id, true)
      if (current && window.confirm('Заменить этот черновик сохранённой версией? При необходимости сначала скачайте черновик.')) {
        showSavedVersion(current); setMode('source')
      }
    } catch (error) { setError((error as Error).message) }
  }
  const preserveBeforeExit = () => {
    const current = readEditor.current?.() ?? markdown
    remember(current)
    return title !== saved.title || current !== saved.markdown
  }
  const openDraft = (draft: NoteDraft) => {
    if (preserveBeforeExit() && !window.confirm('Заменить текущий черновик выбранной копией?')) return
    readEditor.current = undefined
    setMode('source'); setReady(false); setTitle(draft.title); setMarkdown(draft.markdown)
    setEditorInitial(draft.markdown); setRevision(draft.revision)
    setEditorVersion(version => version + 1)
    setConflict(draft.revision !== note.revision); setMergeBase(undefined); setError('')
  }
  const compareVersions = async () => {
    try {
      const current = await library.loadNote(note.id, true)
      if (!current) return
      setSaved({ title: current.title, markdown: current.markdown }); setMergeBase(current); setError('')
    } catch (error) { setError((error as Error).message) }
  }
  const removeCopy = async (copyKey: string, draft: NoteDraft) => {
    if (!window.confirm(`Удалить локальную копию «${draft.title || 'Без названия'}» из браузера?`)) return
    try { await removeClosedDraft(copyKey, draft); setCopyError('') }
    catch (error) { setCopyError((error as Error).message) }
    setCopies(otherNoteDrafts(prefix, key))
  }
  const restoreVersion = async (version: number, currentRevision: number) => {
    if (!canEdit || savingNow.current) return
    if (preserveBeforeExit() && !window.confirm('Заменить несохранённый черновик выбранной версией?')) return
    await runSave(async () => {
      const restored = await library.restoreNote(note.id, version, currentRevision)
      clearNoteDraft(key)
      showSavedVersion(restored)
      setHistoryOpen(false)
    })
  }
  const latest = useRef({ save, preserveBeforeExit })
  latest.current = { save, preserveBeforeExit }
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && (event.key.toLowerCase() === 's' || event.code === 'KeyS') && !event.altKey && !event.shiftKey && !event.isComposing) { event.preventDefault(); void latest.current.save() } }
    const beforeUnload = (event: BeforeUnloadEvent) => { if (latest.current.preserveBeforeExit()) event.preventDefault() }
    const persist = () => { latest.current.preserveBeforeExit() }
    const visibility = () => { if (document.hidden) persist() }
    window.addEventListener('keydown', keydown); window.addEventListener('beforeunload', beforeUnload)
    window.addEventListener('pagehide', persist); document.addEventListener('visibilitychange', visibility)
    return () => {
      persist()
      window.removeEventListener('keydown', keydown); window.removeEventListener('beforeunload', beforeUnload)
      window.removeEventListener('pagehide', persist); document.removeEventListener('visibilitychange', visibility)
    }
  }, [])
  const headingMatchesTitle = /^\s*#\s+([^\n]+)/.exec(markdown)?.[1].trim() === title.trim()
  const message = [
    error || (conflict && !mergeBase ? 'На сервере уже есть более новая версия заметки.' : ''),
    draftLocation === 'tab' ? 'Постоянное хранилище браузера недоступно. Черновик останется в этой вкладке до закрытия или перезагрузки. Сохраните его на сервере или скачайте Markdown.' : '',
    draftLocation === 'editor' ? 'Временная память вкладки заполнена. Сохраните заметку на сервере или скачайте Markdown перед выходом из редактора.' : '',
  ].filter(Boolean).join(' ')
  const saveStatus = saving ? 'Сохраняем на сервере…' : dirty
    ? draftLocation === 'browser' ? 'Черновик сохранён в этом браузере' : draftLocation === 'tab' ? 'Черновик только в этой вкладке' : 'Черновик только в редакторе'
    : conflict || newer ? 'Есть новая версия на сервере'
    : copies.some(copy => (copy.draft.updatedAt ?? 0) > (note.updatedAt ?? 0)) ? 'Есть более свежий локальный черновик' : 'Сохранено на сервере'
  return <section className={`note-editor${headingMatchesTitle ? ' has-document-title' : ''}`}>
    <div className="editor-controls">
      <Link className="editor-back" to={`/notes/${note.id}`}><ArrowLeft size={15} />Чтение</Link>
      <span role="status">{saveStatus}</span>
      <div className="editor-settings-slot" ref={setSettingsSlot}/>
      <Button variant="ghost" size="sm" disabled={saving} onClick={() => setHistoryOpen(true)}><History size={15} />История версий</Button>
      <Button size="sm" disabled={saving || !ready} onClick={() => void save()}><Save size={15} />{mergeBase ? 'Сохранить объединённый текст' : 'Сохранить'}</Button>
    </div>
    {historyOpen && <NoteHistory noteId={note.id} saved={{ ...saved, revision }} onClose={() => setHistoryOpen(false)} onRestore={restoreVersion} />}
    {copies.length > 0 && <details className="editor-draft-copies">
      <summary>Локальные черновики ({copies.length}){copies[0].draft.updatedAt ? ' · ' + new Date(copies[0].draft.updatedAt).toLocaleString('ru-RU') : ''}</summary>
      <p className="field-hint">Эти копии остались в браузере. Открытая копия появится в редакторе и будет сохранена на сервере по кнопке «Сохранить».</p>
      <ul>{copies.map(({ key: copyKey, draft }) => <li key={copyKey}>
        <strong>{draft.title || 'Без названия'}</strong>
        <span className="field-hint">Версия {draft.revision}{draft.updatedAt ? ' · ' + new Date(draft.updatedAt).toLocaleString('ru-RU') : ''}</span>
        {draft.markdown && <p>{draft.markdown.slice(0, 100)}</p>}
        <Button size="sm" variant="outline" disabled={saving} onClick={() => openDraft(draft)}>Открыть копию</Button>
        {copyKey !== prefix && navigator.locks && <Button size="sm" variant="ghost" disabled={saving} onClick={() => void removeCopy(copyKey, draft)}>Удалить копию</Button>}
      </li>)}</ul>
      {copyError && <ErrorNotice message={copyError}/>}
    </details>}
    <label htmlFor="editor-title" className={headingMatchesTitle ? 'field-hint title-caption' : 'sr-only'}>Название заметки</label>
    <input id="editor-title" className="editor-title" placeholder="Название заметки" value={title} maxLength={120} onChange={event => setTitle(event.target.value)} />
    {message && <ErrorNotice className="editor-error" message={message}>
      {failure.code === 'STORAGE_QUOTA' && ownsCourse && <Link className="inline-action" to={'/settings?course=' + note.courseId + '#storage'} state={{ fromNote: note.id }}>Открыть хранилище</Link>}
      <Button variant="outline" size="sm" onClick={() => downloadText(readEditor.current?.() ?? markdown, `${title || 'Черновик'}.md`)}>Скачать черновик</Button>
      {conflict && <Button variant="outline" size="sm" onClick={() => void compareVersions()}>Сравнить с серверной версией</Button>}
      {conflict && <Button variant="outline" size="sm" onClick={() => void resetToCurrent()}>Загрузить актуальную версию</Button>}
    </ErrorNotice>}
    {mergeBase && <section className="editor-merge">
      <h2>Версия на сервере · {mergeBase.revision}</h2><strong>{mergeBase.title}</strong>
      <textarea readOnly aria-label="Markdown на сервере" value={mergeBase.markdown} rows={6}/>
      <p className="field-hint">Перенесите нужные изменения в свой черновик. Кнопка «Сохранить объединённый текст» отправит его как следующую версию.</p>
    </section>}
    {!ready && <Loading />}
    <TabBar label="Режим редактора" panelId="note-editor-panel" value={mode} onValueChange={value => {
      if (value === mode) return
      const current = readEditor.current?.() ?? markdown
      setMarkdown(current); setEditorInitial(current); readEditor.current = undefined; setMode(value); setReady(false)
    }} items={[{ value: 'visual', label: 'Визуально' }, { value: 'source', label: 'Markdown' }]} />
    <div id="note-editor-panel" role="tabpanel" aria-labelledby={`note-editor-panel-${mode}-tab`}>
      {mode === 'visual' ? <CrepeEditor settingsSlot={settingsSlot} key={editorVersion} initial={editorInitial} noteId={note.id} onChange={setMarkdown}
        onReady={read => { readEditor.current = read; setReady(true) }} onError={setError} />
        : <Suspense fallback={null}><SourceEditor key={editorVersion} initial={editorInitial} onChange={setMarkdown} onReady={read => { readEditor.current = read; setReady(true) }} /></Suspense>}
    </div>
  </section>
}
