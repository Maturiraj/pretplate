import { expect, it } from 'vitest'
import { PAYWALL_COPY } from '@/lib/ab/paywallVariant'

it.each(['control', 'roi'])('%s: kartica obećava spremnost, a ne vjerojatnost upisa', variant => {
  const copy = Object.values(PAYWALL_COPY.puttingRate[variant]).join(' ')
  expect(copy).toMatch(/za prijemni/)
  expect(copy).toMatch(/skriptama, vježbama i simulatorima/)
  expect(copy).not.toMatch(/vjerojatnost|šans|statisti|historical|upis/i)
})
