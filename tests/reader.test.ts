import { describe, it, expect } from 'vitest'
import { visit } from 'unist-util-visit'
import { compileMarkdown } from '../web/src/quartz/reader'
import type { Element } from 'hast'

describe('ready-made Markdown pipeline with original Quartz components', () => {
  it('renders formulas, code, tables and duplicate heading anchors', () => {
    const { tree, toc } = compileMarkdown('# Заголовок\n\n## Формула\n\n$$\nx^2 + y^2 = z^2\n$$\n\n## Формула\n\n```js\nconst x = 1\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |')
    expect(toc.map(t => t.slug)).toEqual(['section-формула', 'section-формула-1'])
    const tags: string[] = []
    visit(tree, 'element', (node: Element) => { tags.push(node.tagName) })
    expect(tags).toContain('math')
    expect(tags).toContain('table')
    expect(tags).toContain('pre')
  })
  it('drops executable HTML and external images and blocks unsafe link schemes', () => {
    const { tree } = compileMarkdown('<script>alert(1)</script>\n\n[click](javascript:alert%281%29)\n\n![tracking](https://attacker.example/pixel)')
    const serialized = JSON.stringify(tree)
    expect(serialized).not.toContain('"tagName":"script"')
    expect(serialized).not.toContain('"src":"https:')
    expect(serialized).not.toContain('"href":"javascript:')
  })
  it('resolves ordinary Markdown fragments to the rendered heading IDs', () => {
    const section = encodeURIComponent('раздел')
    const { tree } = compileMarkdown(`[Первый](#${section}) [Второй](#${section}-1) [Прямая](#section-раздел) [Иная](#missing) [На сайте](https://example.org/#раздел)\n\n## Раздел\n\n### Раздел`)
    const hrefs: unknown[] = []
    visit(tree, 'element', (node: Element) => { if (node.tagName === 'a') hrefs.push(node.properties.href) })
    expect(hrefs.map(href => decodeURI(String(href)))).toEqual([
      '#section-раздел', '#section-раздел-1', '#section-раздел', '#missing', 'https://example.org/#раздел',
    ])
  })
})

it('keeps illustration alt text and captions separate from the validated size', () => {
  const { tree } = compileMarkdown([
    '![Узел](/demo-replication.svg "Подпись [width=75%]")',
    'Текст ![0.50](/demo-replication.svg) внутри строки.',
    '![Оригинал](/demo-replication.svg "Текст [width=javascript:bad]")',
  ].join('\n\n'))
  const images: Element[] = []
  visit(tree, 'element', (node: Element) => { if (node.tagName === 'img') images.push(node) })
  expect(images.map(image => [image.properties.alt, image.properties.title, image.properties.dataImageScale])).toEqual([
    ['Узел', 'Подпись', 0.75], ['', undefined, 0.5], ['Оригинал', 'Текст [width=javascript:bad]', undefined],
  ])
})

it('points every footnote and backlink to an existing id including repeated and Cyrillic references', () => {
  const {tree, toc} = compileMarkdown('Текст[^1] и ещё[^1], слово[^источник].\n\n[^1]: Примечание\n[^источник]: Книга')
  const ids = new Set<string>()
  const targets: string[] = []
  visit(tree, 'element', (node: Element) => {
    if (node.properties.id) ids.add(String(node.properties.id))
    if (node.tagName === 'a') targets.push(String(node.properties.href).slice(1))
  })
  expect(targets.length).toBe(6)
  expect(targets.filter(id => !ids.has(decodeURIComponent(id)))).toEqual([])
  expect(toc).toEqual([])
})

it('creates an outline from math source before KaTeX renders its accessible and visual layers', () => {
  const {tree, toc} = compileMarkdown('## Объём $x^2$')
  expect(toc.map(entry => entry.text)).toEqual(['Объём x^2'])
  expect(JSON.stringify(tree)).toContain('"tagName":"math"')
})
