import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { PAYWALL_COPY } from '@/lib/ab/paywallVariant'

it('limit AI Profesora na /pretplata jednak je onome koji provodi poslužitelj', () => {
  const [, limit] = readFileSync('lib/ai-usage/ledger.js', 'utf8').match(/'ai-profesor' \? (\d+)/)
  const page = readFileSync('app/pretplata/page.js', 'utf8')
  expect(page).toContain(`${limit} poruka mjesečno`)
  expect(page).toContain(`>${limit} / mj<`)
  expect(page).not.toMatch(/30 poruka|30 \/ dan/)
})

it('paywall ne navodi brojke bez izvora', () => {
  const { aiBriefing, simulatorFree } = PAYWALL_COPY
  const copy = JSON.stringify([aiBriefing, simulatorFree])
  expect(copy).not.toMatch(/15\+|500 ?€/)
})
