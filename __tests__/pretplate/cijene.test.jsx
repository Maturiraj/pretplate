// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => ({ user: null, planType: null, isPaid: false, isPro: false }) }))

import { loadPage } from './loadPage'
import { CHECKOUT_PLANS } from '@/lib/billing/checkoutPlans'
import { formatAmount, getPrice, PLANS, PRICES, upgradeOffer } from '@/lib/billing/plans'
import { checkPrices, comparePrice, isTestKey } from '@/lib/billing/provjeri-cijene.mjs'
import { getUpgradeText } from '@/lib/entitlements'

afterEach(cleanup)

describe('jedan izvor cijena', () => {
  it('pokriva točno planove koje checkout prodaje', () => {
    expect(Object.keys(PRICES)).toEqual([...CHECKOUT_PLANS])
  })

  it('godišnji Pro daje mjesečni i ukupni iznos iz iste cijene', () => {
    expect(getPrice('pro', 'yearly')).toEqual({
      checkoutPlan: 'pro_god',
      perMonth: '7,50',
      perMonthLabel: '7,50 €/mj',
      total: '90',
      totalLabel: '90 € godišnje',
      savingsPercent: 25,
    })
  })

  it('cijeli iznos piše bez decimala', () => {
    expect([499, 999, 750, 9000].map(formatAmount)).toEqual(['4,99', '9,99', '7,50', '90'])
  })

  it.each([[9000, 25], [11988, 0], [12000, 0], [15000, 0]])('godišnja cijena %i centi: ušteda %i %%', async (amountCents, expected) => {
    vi.resetModules()
    const source = readFileSync('lib/billing/plans.js', 'utf8').replace('amountCents: 9000', `amountCents: ${amountCents}`)
    const plans = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`)
    expect(plans.getPrice('pro', 'yearly').savingsPercent).toBe(expected)
  })

  it('godišnji Standard daje mjesečni i ukupni iznos te izračunatu uštedu', () => {
    expect(getPrice('starter', 'yearly')).toEqual({
      checkoutPlan: 'starter_god',
      perMonth: '3,75',
      perMonthLabel: '3,75 €/mj',
      total: '45',
      totalLabel: '45 € godišnje',
      savingsPercent: 25,
    })
  })

  it('ne izmišlja cijenu plana koji se ne prodaje', () => {
    expect(getPrice('nepoznat')).toBeNull()
  })

  it('zadržava oblik koji simulator već koristi', () => {
    expect(PLANS.starter).toEqual({ tier: 'starter', name: 'Standard', priceEur: 4.99, priceLabel: '4,99 €/mj', checkoutPlan: 'starter' })
    expect(upgradeOffer()).toEqual({ planName: 'Pro', price: '9,99 €/mj' })
    expect(getUpgradeText('AI_PROFESOR', {})).toContain(PLANS.pro.priceLabel)
  })

  it.each([
    'app/pro/page.js', 'app/pretplata/page.js', 'lib/entitlements.js',
    'lib/ab/paywallVariant.js', 'components/shared/UpgradePrompt.jsx',
  ])('%s nema ručno upisane cijene', file => {
    expect(readFileSync(file, 'utf8')).not.toMatch(/\d+,\d\d ?€|'\d+,\d\d'|\b90 ?€/)
  })
})

it('/pro za godišnji plan prikazuje ukupan iznos naplate', async () => {
  const ProPage = await loadPage('app/pro/page.js')
  render(<ProPage />)
  // Početni prikaz je mjesečni.
  expect(screen.queryByText(/90 €/)).toBeNull()
  expect(screen.getAllByText('Naplaćuje se svaki mjesec')).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: /Godišnje/ }))
  expect(screen.getByText(/Naplaćuje se 90 € odjednom, obnavlja se svake godine · ušteda 25%/)).toBeTruthy()
  expect(screen.queryByText(/6,99/)).toBeNull()
  expect(screen.getByRole('button', { name: /Godišnje/ }).textContent).toBe('Godišnje−25%')
  expect(screen.getByText(/Naplaćuje se 45 € odjednom, obnavlja se svake godine · ušteda 25%/)).toBeTruthy()
  expect(screen.getByText('3,75€')).toBeTruthy()
})

describe('usporedba sa Stripeom', () => {
  const stripePrice = { unit_amount: 9000, currency: 'eur', recurring: { interval: 'year', interval_count: 1 }, active: true, livemode: false }

  it('prihvaća samo testni ključ i bez njega ne šalje zahtjev', async () => {
    expect(isTestKey('sk_test_x')).toBe(true)
    for (const STRIPE_SECRET_KEY of [undefined, '', 'sk_live_x', 'rk_live_x']) {
      const fetchImpl = vi.fn()
      await expect(checkPrices({ env: { STRIPE_SECRET_KEY }, fetchImpl })).rejects.toThrow(/testni/)
      expect(fetchImpl).not.toHaveBeenCalled()
    }
  })

  it('javlja svaku razliku', () => {
    expect(comparePrice(PRICES.pro_god, stripePrice)).toEqual([])
    expect(comparePrice(PRICES.pro_god, { ...stripePrice, unit_amount: 9900 })).toEqual(['iznos: očekivano 9000, u Stripeu 9900'])
    expect(comparePrice(PRICES.pro, stripePrice)).toHaveLength(2)
  })

  it('hvata Stripe cijenu koja je ostala na starom iznosu', async () => {
    const env = { STRIPE_SECRET_KEY: 'sk_test_x', ...Object.fromEntries(Object.values(PRICES).map(({ priceEnv }) => [priceEnv, priceEnv])) }
    const old = { [PRICES.starter.priceEnv]: 999, [PRICES.starter_god.priceEnv]: 4500, [PRICES.pro.priceEnv]: 1999, [PRICES.pro_god.priceEnv]: 11988 }
    const fetchImpl = vi.fn(async url => {
      const id = url.split('/').at(-1)
      return { ok: true, json: async () => ({ ...stripePrice, unit_amount: old[id], recurring: { interval: id.includes('YEARLY') ? 'year' : 'month', interval_count: 1 } }) }
    })
    expect(await checkPrices({ env, fetchImpl })).toEqual([
      { plan: 'starter', problems: ['iznos: očekivano 499, u Stripeu 999'] },
      { plan: 'starter_god', problems: [] },
      { plan: 'pro', problems: ['iznos: očekivano 999, u Stripeu 1999'] },
      { plan: 'pro_god', problems: ['iznos: očekivano 9000, u Stripeu 11988'] },
    ])
  })

  it('nepostavljenu ili nedostupnu cijenu ne računa kao ispravnu', async () => {
    const env = { STRIPE_SECRET_KEY: 'sk_test_x', [PRICES.pro.priceEnv]: 'price_x' }
    const results = await checkPrices({ env, fetchImpl: vi.fn(async () => ({ ok: false, status: 404 })) })
    expect(results.every(({ problems }) => problems.length > 0)).toBe(true)
  })
})
