import type { SourceKind } from '../data/model'

export const maxTextChars = 1_000_000
export const accept = {
  video: '.mp4,.mkv,.mov,.webm', audio: '.mp3,.wav,.m4a,.ogg,.flac', text: '.txt', pdf: '.pdf',
}

export type Materials = {
  kind: SourceKind
  source?: File
  pdf?: File
  text?: string
  editedAt?: number
  example?: boolean
  missingSource?: string
  missingPdf?: string
  missingText?: boolean
}

export function fileKind(name: string): SourceKind | undefined {
  const extension = name.slice(name.lastIndexOf('.')).toLowerCase()
  return (Object.keys(accept) as SourceKind[]).find(kind => accept[kind].split(',').includes(extension))
}

export function fileError(file: File, kind = fileKind(file.name)) {
  if (!kind) return 'Выберите видео, аудиозапись, PDF или TXT.'
  if (kind !== fileKind(file.name)) return `Допустимые форматы: ${accept[kind].replaceAll(',', ', ')}.`
  if (kind === 'pdf') return !file.size || file.size > 50 * 1024 ** 2 ? 'Выберите непустую PDF-презентацию размером до 50 МБ.' : ''
  if (kind === 'text') return !file.size || file.size > maxTextChars * 4 ? 'Выберите непустой TXT в UTF-8 до 1 000 000 символов.' : ''
  if (!file.size || file.size > 512 * 1024 ** 2) return 'Выберите непустую запись размером до 512 МБ.'
  return ''
}

// Persist only enough information to request the missing parts after reload.
export function materialMetadata(value: Materials): Materials {
  return {
    kind: value.kind, example: value.example,
    missingSource: value.source?.name ?? value.missingSource,
    missingPdf: value.pdf?.name ?? value.missingPdf,
    missingText: !!value.text || value.missingText,
  }
}

export function sourceTitle(value: Materials) {
  if (value.text) return 'Конспект по тексту'
  const name = value.source?.name ?? value.missingSource ?? value.pdf?.name ?? value.missingPdf ?? ''
  return name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').slice(0, 120).replace(/[\uD800-\uDBFF]$/, '')
}

export function attachFiles(value: Materials, files: File[]): { materials: Materials } | { source: string } | { pdf: string } {
  const pdfs = files.filter(file => fileKind(file.name) === 'pdf')
  const sources = files.filter(file => fileKind(file.name) !== 'pdf')
  if (pdfs.length + Number(!!value.pdf) > 1 || sources.length + Number(!!(value.source || value.text)) > 1) {
    return { source: 'Выберите одно видео, аудио или TXT и не больше одной презентации.' }
  }
  let next = value
  if (sources[0]) {
    const file = sources[0]
    const kind = fileKind(file.name)
    const error = fileError(file)
    if (!kind || error) return { source: error }
    next = { ...next, kind, source: file, missingSource: undefined, missingText: false }
  }
  if (pdfs[0]) {
    const error = fileError(pdfs[0], 'pdf')
    if (error) return { pdf: error }
    const kind = (next.source || next.text || next.missingSource || next.missingText) ? next.kind : 'pdf'
    next = { ...next, kind, pdf: pdfs[0], missingPdf: undefined, example: false }
  }
  return { materials: next }
}

export function materialErrors(value: Materials) {
  const errors: Record<string, string> = {}
  if (value.missingSource) {
    errors.source = value.kind === 'video' ? 'Видеофайл недоступен после перезагрузки.' : 'Выберите файл заново после перезагрузки.'
  } else if (value.kind === 'text' && !value.source) {
    if (!value.text?.trim()) errors.source = 'Вставьте текст или выберите непустой TXT.'
    else if (value.text.includes('\0')) errors.source = 'Удалите из текста непечатаемый символ NUL.'
    else if (value.text.length > 2 * maxTextChars || (value.text.length > maxTextChars && [...value.text].length > maxTextChars)) errors.source = 'Сократите текст до 1 000 000 символов.'
  } else if (value.kind !== 'pdf' && !value.source) {
    errors.source = value.kind === 'audio' ? 'Выберите аудиофайл.' : 'Выберите видеофайл.'
  }
  if (value.missingPdf) errors.pdf = 'Файл презентации недоступен после перезагрузки.'
  else if (value.kind === 'pdf' && !value.pdf) errors.pdf = 'Выберите PDF-презентацию.'
  return errors
}

export function sourceFile({ source, text, editedAt }: Materials) {
  // Keep the identity on a retry, even if the first POST lost its response.
  return text ? new File([text], 'Исходный текст.txt', { type: 'text/plain', lastModified: editedAt }) : source
}
