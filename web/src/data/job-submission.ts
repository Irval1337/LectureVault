import type { JobInput } from './model'

type Submission = { signature: string; id: string }
const pending = new Map<string, Submission>()
const slot = (userId: string) => 'lecturevault.job-submission.' + userId

export function jobSubmissionId(userId: string, input: JobInput, source?: File, pdf?: File) {
  const fileIdentity = (file?: File) => file ? [file.name, file.size, file.lastModified] : null
  const signature = JSON.stringify([input, fileIdentity(source), fileIdentity(pdf)])
  const key = slot(userId)
  let saved = pending.get(key)
  try { saved ??= JSON.parse(sessionStorage.getItem(key) || 'null') } catch { /* use this tab's memory */ }
  if (saved?.signature === signature && typeof saved.id === 'string') return saved.id
  const submission = { signature, id: crypto.randomUUID() }
  pending.set(key, submission)
  try { sessionStorage.setItem(key, JSON.stringify(submission)) } catch { /* stable until reload */ }
  return submission.id
}

export function clearJobSubmission(userId: string, id?: string) {
  const key = slot(userId)
  if (!id || pending.get(key)?.id === id) pending.delete(key)
  try {
    if (!id || JSON.parse(sessionStorage.getItem(key) || 'null')?.id === id) sessionStorage.removeItem(key)
  } catch { /* The confirmed server response is authoritative. */ }
}
