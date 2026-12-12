import { useEffect, useRef } from 'react'
import { isLight, subscribeTheme } from './theme'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark'

export function SourceEditor({ initial, onChange, onReady }: { initial: string; onChange: (markdown: string) => void; onReady: (read: () => string) => void }) {
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef({ onChange, onReady })
  callbacks.current = { onChange, onReady }
  useEffect(() => {
    const colors = new Compartment()
    const highlighting = () => syntaxHighlighting(isLight() ? defaultHighlightStyle : oneDarkHighlightStyle)
    // Retain CodeMirror's immutable document during a burst of edits. Save, navigation
    // and mode switching can still read the very last transaction synchronously.
    let pending: number | undefined
    const read = (): string => view.state.doc.toString()
    const flush = () => {
      if (pending === undefined) return
      window.clearTimeout(pending)
      pending = undefined
      callbacks.current.onChange(read())
    }
    const view = new EditorView({ parent: host.current!, state: EditorState.create({ doc: initial, extensions: [
      markdown(), lineNumbers(), history(), keymap.of([...defaultKeymap, ...historyKeymap]), colors.of(highlighting()), EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': 'Исходный Markdown', role: 'textbox', 'aria-multiline': 'true' }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged) return
        if (pending === undefined) pending = window.setTimeout(flush, 150)
      }),
      EditorView.domEventHandlers({ blur: flush }),
      EditorView.theme({ '&': { background: 'var(--surface-page)', color: 'var(--text-body)', minHeight: '400px' }, '&.cm-focused': { outline: 'none' }, '.cm-content': { fontFamily: 'var(--font-code)', fontSize: '13px', lineHeight: '1.8', padding: '20px 0' }, '.cm-gutters': { background: 'var(--surface-navigation)', color: 'var(--text-muted)', border: 'none' }, '.cm-cursor': { borderLeftColor: 'var(--accent)' }, '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { background: 'var(--surface-selected)' } }, { dark: true }),
    ] }) })
    callbacks.current.onReady(read)
    const stop = subscribeTheme(() => view.dispatch({ effects: colors.reconfigure(highlighting()) }))
    return () => { window.clearTimeout(pending); stop(); view.destroy() }
  }, [initial])
  return <div className="source-editor-host" ref={host} />
}
