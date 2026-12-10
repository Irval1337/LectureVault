import { afterEach, expect, it, vi } from 'vitest'
import type { JobInput } from '../web/src/data/model'

afterEach(() => vi.unstubAllGlobals())

it('reuses an unconfirmed submission after reload and creates new keys for changed or completed work', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  const input: JobInput = { courseId: 'course', title: 'Лекция', sourceType: 'file', sourceName: 'sum.mp4', preset: 'lecture', length: 'medium', instructions: '', timestamps: false }
  const file = (time: number) => new File(['video'], input.sourceName, { lastModified: time })
  let module = await import('../web/src/data/job-submission')
  const original = module.jobSubmissionId('user', input, file(1))
  expect(module.jobSubmissionId('other', input, file(1))).not.toBe(original)
  vi.resetModules()
  module = await import('../web/src/data/job-submission')
  expect(module.jobSubmissionId('user', input, file(1))).toBe(original)
  const changedFile = module.jobSubmissionId('user', input, file(2))
  expect(changedFile).not.toBe(original)
  const changed = { ...input, instructions: 'Выделить определения' }
  const changedSettings = module.jobSubmissionId('user', changed, file(2))
  expect(changedSettings).not.toBe(changedFile)
  module.clearJobSubmission('user', original)
  expect(module.jobSubmissionId('user', changed, file(2))).toBe(changedSettings)
  module.clearJobSubmission('user', changedSettings)
  expect(module.jobSubmissionId('user', changed, file(2))).not.toBe(changedSettings)
})
