import { execFileSync } from 'node:child_process'
import { expect } from '@playwright/test'

// Runs inside the authenticated HTTPS acceptance session, against the offline STT service.
export async function checkSpeech(page) {
  const webm = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'])
  const { courseId, target } = await page.evaluate(async () => {
    const state = await (await fetch('/api/state')).json()
    if (state.transcriptionProvider !== 'openrouter' || !state.transcriptionAllowed) throw Error('Remote STT unavailable')
    const key = await fetch('/api/providers/openai/key', {
      method: 'POST', headers: { 'X-LectureVault': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://model-api:8091/v1', apiKey: '' }),
    })
    if (!key.ok) throw Error(await key.text())
    return { courseId: state.courses[0].id, target: state.transcriptionTarget }
  })

  for (const reused of [false, true]) {
    const id = await page.evaluate(async ({ base64, courseId, target }) => {
      const form = new FormData()
      form.append('metadata', JSON.stringify({ courseId, title: 'HTTPS STT', provider: 'openai',
        model: 'local-study:v2', targetWords: 750, language: 'ru' }))
      const file = new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type: 'video/webm' })
      form.append('video', file, 'lecture.webm')
      const response = await fetch('/api/jobs', { method: 'POST', headers: { 'X-LectureVault': '1', 'X-LectureVault-STT': target }, body: form })
      if (!response.ok) throw Error(await response.text())
      return (await response.json()).id
    }, { base64: webm.toString('base64'), courseId, target })
    await expect.poll(() => page.evaluate(async id => {
      const job = await (await fetch('/api/jobs/' + id)).json()
      if (job.status === 'failed') throw Error(job.errorCode + ' ' + job.error)
      return job.status
    }, id), { timeout: 60000 }).toBe('ready')
    const result = await page.evaluate(async id => {
      const job = await (await fetch('/api/jobs/' + id)).json()
      const transcript = await (await fetch('/api/assets/' + job.transcriptAssetId)).text()
      const markdown = await (await fetch('/api/notes/' + job.noteId + '/export')).text()
      return { transcript, markdown, reused: job.transcriptReused }
    }, id)
    expect(result.transcript).toBe('Тестовая расшифровка получена через аудио API.')
    expect(result.markdown).toContain(result.transcript)
    expect(result.reused).toBe(reused)
  }
  console.log('PASS: HTTPS upload → FFmpeg → OpenRouter-compatible STT → Markdown and TXT, including cache reuse.')
}
