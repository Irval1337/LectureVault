import { defineConfig } from '@playwright/test'
import base from '../playwright.config'

// This is an opt-in capture run, not part of the acceptance suite.
export default defineConfig({
  ...base, testDir: '.', testMatch: 'gallery.spec.ts',
  outputDir: '../test-results/gallery-playwright', timeout: 180000,
})
