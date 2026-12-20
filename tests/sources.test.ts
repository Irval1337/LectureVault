import { expect, it } from 'vitest'
import { isRecording, jobSteps, savedSourceKind, sourceLabel, textLabel, type Job, type SourceKind } from '../web/src/data/model'
import { attachFiles, fileError, fileKind, materialErrors, materialMetadata, sourceFile, sourceTitle, type Materials } from '../web/src/lib/source-file'

const video = new File(['x'], 'Все_о_деревьях.mp4')
const audio = new File(['x'], 'Алгоритмы.OGG')
const pdf = new File(['x'], 'Слайды.pdf')
const txt = new File(['x'], 'Лекция.txt')
const empty: Materials = { kind: 'video' }

it.each(['mp3', 'wav', 'm4a', 'ogg', 'flac'])('recognizes %s without trusting the client MIME', extension => {
  const file = new File(['recording'], 'one.' + extension.toUpperCase(), { type: 'video/mp4' })
  expect(fileKind(file.name)).toBe('audio')
  expect(fileError(file, 'audio')).toBe('')
  expect(fileError(file, 'video')).not.toBe('')
})

it('selects the primary and supplemental material atomically regardless of order', () => {
  for (const source of [video, audio, txt, undefined]) {
    for (const hasPdf of [true, false]) {
      if (!source && !hasPdf) continue
      const files = [...(source ? [source] : []), ...(hasPdf ? [pdf] : [])]
      const result = attachFiles(empty, files)
      expect(result).toEqual(attachFiles(empty, files.reverse()))
      if (!('materials' in result)) throw new Error('Valid input rejected')
      expect(materialErrors(result.materials)).toEqual({})
      expect(result.materials.kind).toBe(source ? fileKind(source.name) : 'pdf')
      expect(sourceTitle(result.materials)).toBe((source ?? pdf).name.split('.')[0].replaceAll('_', ' '))
      expect(result.materials.pdf).toBe(hasPdf ? pdf : undefined)
      expect(result.materials.source).toBe(source)
      expect(materialErrors(materialMetadata(result.materials))).not.toEqual({})
    }
  }
})

it('rejects duplicate, oversize and unsupported files and an empty or overlong text', () => {
  for (const files of [[pdf, pdf], [audio, video], [txt, audio], [video, new File([], 'empty.pdf')], [new File(['x'], 'no.txt.exe')]]) {
    expect(attachFiles(empty, files)).not.toHaveProperty('materials')
  }
  expect(attachFiles({ kind: 'text', text: 'pending' }, [txt])).not.toHaveProperty('materials')
  expect(fileError({ name: 'a.mp3', size: 512 * 1024 ** 2 + 1 } as File)).not.toBe('')
  for (const text of ['  \n', 'n\0ul', 'a'.repeat(1_000_001)]) {
    expect(materialErrors({ kind: 'text', text, pdf })).toHaveProperty('source')
  }
})

it('keeps pasted text out of persistent metadata but stable across resubmission', async () => {
  const value: Materials = { kind: 'text', text: 'Секретная рукопись', editedAt: 42, pdf }
  expect(JSON.stringify(materialMetadata(value))).not.toContain(value.text)
  expect(materialMetadata(value)).toMatchObject({ missingText: true, missingPdf: pdf.name })
  expect(materialErrors(value)).toEqual({})
  expect(await sourceFile(value)?.text()).toBe(value.text)
  expect(sourceFile(value)?.lastModified).toBe(42)
})

it('shows only relevant stages, labels and saved materials for both old and new jobs', () => {
  function job(sourceKind?: SourceKind, other?: Partial<Job>) { return { sourceKind, ...other } as Job }
  for (const kind of [undefined, 'video', 'audio'] as const) {
    expect(isRecording(job(kind))).toBe(true)
    expect(jobSteps(job(kind))).toHaveLength(3)
    expect(jobSteps(job(kind, { fromSaved: true })).map(step => step.status)).toEqual(['preparing', 'generating'])
  }
  for (const kind of ['text', 'pdf'] as const) {
    expect(isRecording(job(kind))).toBe(false)
    expect(jobSteps(job(kind)).map(step => step.status)).toEqual(['preparing', 'generating'])
  }
  expect(textLabel(job('text'))).toBe('Исходный текст')
  expect(sourceLabel(job('text', { pdfName: pdf.name }))).toBe('По тексту и PDF')
  expect(savedSourceKind(job('text', { transcriptAssetId: 't' }))).toBe('text')
  expect(savedSourceKind(job('audio', { pdfAssetId: 'p' }))).toBe('pdf')
  expect(savedSourceKind(job('pdf', { pdfAssetId: 'p', errorCode: 'INVALID_PDF' }))).toBeUndefined()
  expect(savedSourceKind(job('pdf', { pdfAssetId: 'p', errorCode: 'IMAGE_MODEL_REQUIRED' }))).toBe('pdf')
})
