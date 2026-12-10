import type { Transcription } from '../data/model'

export function TranscriptionNotice({ transcriptionProvider, transcriptionHost, transcriptionAllowed, retry = false }: Transcription & { retry?: boolean }) {
  const remote = transcriptionProvider === 'openrouter' || transcriptionProvider === 'openai'
  const recipient = transcriptionHost === 'openrouter.ai' ? 'OpenRouter (openrouter.ai)'
    : transcriptionHost === 'api.openai.com' ? 'OpenAI (api.openai.com)'
    : transcriptionHost ? 'сервис ' + transcriptionHost
    : transcriptionProvider === 'openrouter' ? 'OpenRouter' : 'внешний сервис распознавания'
  if (!remote && transcriptionAllowed !== false) return null
  return <p className="field-hint">
    {remote && <>Для распознавания LectureVault отправляет аудиодорожку видео в {recipient}. Ключ сервиса предоставляет администратор. </>}
    {remote && retry && <>Повтор начнёт распознавание сначала. Уже отправленные фрагменты могут быть оплачены повторно. </>}
    {transcriptionAllowed === false && <strong>Распознавание видео отключено для вашего аккаунта. За доступом обратитесь к администратору.</strong>}
  </p>
}
