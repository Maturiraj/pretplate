import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { PAYWALL_COPY } from '@/lib/ab/paywallVariant'

it.each(['app/pretplata/page.js', 'app/pro/page.js'])('limit AI Profesora na %s naveden je jednom i jednak onome koji provodi poslužitelj', file => {
  const [, limit] = readFileSync('lib/ai-usage/ledger.js', 'utf8').match(/'ai-profesor' \? (\d+)/)
  const page = readFileSync(file, 'utf8')
  expect(page.match(/\d+ (?:poruka|\/ mj\b)[^.<']*/g).map(text => text.slice(0, `${limit} poruka mjesečno`.length))).toEqual([`${limit} poruka mjesečno`])
  expect(page).not.toMatch(/30 poruka|30 \/ dan/)
})

it('paywall ne navodi brojke bez izvora', () => {
  const { aiBriefing, simulatorFree } = PAYWALL_COPY
  const copy = JSON.stringify([aiBriefing, simulatorFree])
  expect(copy).not.toMatch(/15\+|500 ?€/)
})
