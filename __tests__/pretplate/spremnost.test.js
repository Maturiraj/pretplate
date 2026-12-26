import { expect, it } from 'vitest'
import { PAYWALL_COPY } from '@/lib/ab/paywallVariant'

it.each(['control', 'roi'])('%s: kartica točno opisuje spremnost i ne prodaje je', variant => {
  const { title, desc, ...rest } = PAYWALL_COPY.puttingRate[variant]
  expect(title).toBe('Spremnost za prijemni')
  expect(desc).toBe('Na temelju zabilježenog napretka u učenju.')
  const copy = [title, desc, ...Object.values(rest)].join(' ')
  expect(copy).not.toMatch(/vjerojatnost|šans|statisti|historical|upis|vježb|simulator|€|instruktor/i)
})
