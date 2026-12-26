import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(['app/pretplata/page.js', 'app/pro/page.js', 'app/uspjeh/page.js'])('%s ne nudi pretplatu za škole ni razrede', file => {
  expect(readFileSync(file, 'utf8')).not.toMatch(/\bEdu\b|škol|razred|dashboard za nastavnike/i)
})
