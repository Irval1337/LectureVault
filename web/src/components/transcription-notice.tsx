export function SpeechRecipient({ host }: { host?: string }) {
  if (!host) return null
  return <p className="field-hint">Для распознавания аудио будет отправлено на <bdi>{host}</bdi>.</p>
}

export function TranscriptionNotice() {
  return <p className="field-hint">Распознавание видео и аудио отключено для вашего аккаунта. Можно использовать PDF или текст.</p>
}
