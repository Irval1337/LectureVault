import { classHighlighter, highlightCode } from '@lezer/highlight'

// Render only text and known token classes. Markdown must never supply HTML here.
async function highlight(code: HTMLElement, language: string, text: string) {
  const { languages } = await import('@codemirror/language-data')
  const description = languages.find(item => item.alias.includes(language.toLowerCase()))
  if (!description || !code.isConnected) return
  const support = await description.load()
  if (!code.isConnected) return
  const fragment = document.createDocumentFragment()
  highlightCode(text, support.language.parser.parse(text), classHighlighter, (value, classes) => {
    if (!classes) fragment.append(value)
    else {
      const token = document.createElement('span')
      token.className = classes
      token.textContent = value
      fragment.append(token)
    }
  }, () => fragment.append('\n'))
  code.replaceChildren(fragment)
}

export function codeTools(host: HTMLElement) {
  let remaining = 100_000
  for (const code of host.querySelectorAll<HTMLElement>('pre > code')) {
    const pre = code.parentElement!
    const language = code.className.match(/\blanguage-([^\s]+)/)?.[1] ?? ''
    const text = code.textContent ?? ''
    const bar = document.createElement('span')
    const name = document.createElement('span')
    const copy = document.createElement('button')
    bar.className = 'reader-code-tools'
    name.textContent = language || 'Код'
    copy.type = 'button'
    copy.textContent = 'Скопировать'
    copy.setAttribute('aria-live', 'polite')
    let reset: number
    copy.onclick = async () => {
      clearTimeout(reset)
      try {
        await navigator.clipboard.writeText(text.replace(/\n$/, ''))
        copy.textContent = 'Скопировано'
      } catch {
        copy.textContent = 'Не скопировано'
      }
      reset = window.setTimeout(() => { copy.textContent = 'Скопировать' }, 1800)
    }
    bar.append(name, copy)
    pre.prepend(bar)

    // Keep a single scrollable code element, with line numbers outside the selection.
    const count = text.split('\n', 2001).length - Number(text.endsWith('\n'))
    if (count > 0 && count <= 2000) {
      pre.dataset.numbers = Array.from({ length: count }, (_, n) => n + 1).join('\n')
    }
    if (language && language !== 'text' && text.length <= remaining && text.length <= 40_000) {
      remaining -= text.length
      // A language pack can be missing or offline. Plain text remains usable.
      void highlight(code, language, text).catch(() => {})
    }
  }
}
