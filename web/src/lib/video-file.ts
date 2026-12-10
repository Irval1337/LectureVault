export function videoFileError(file: File) {
  if (!/\.(mp4|mkv|mov|webm)$/i.test(file.name)) return 'Выберите видео MP4, MKV, MOV или WebM.'
  if (!file.size || file.size > 512 * 1024 * 1024) return 'Выберите непустое видео размером до 512 МБ.'
  return ''
}
