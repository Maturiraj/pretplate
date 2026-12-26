import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLockedBillingDb } from './bazaFunkcije'

const mocks = vi.hoisted(() => ({ db: null, stripe: { subscriptions: { retrieve: vi.fn() }, checkout: { sessions: { retrieve: vi.fn() } } }, track: vi.fn(() => Promise.resolve()) }))
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], set: vi.fn() }) }))
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db }))
vi.mock('@/lib/stripe', () => ({ getStripe: () => mocks.stripe }))
vi.mock('@/lib/analytics/paywallEvents', () => ({ PAYWALL_EVENTS: {}, trackPaywallEventServer: mocks.track }))

import { requirePro, requireStandardOrPro } from '@/lib/billing/requirePro'
import { getUserEntitlements, getUserTier, loadUserTier } from '@/lib/billing/subscriptions'
import { POST as refresh } from '@/app/api/billing/refresh/route'

const paid = plan => [{ user_id: 'u1', plan, status: 'active', stripe_subscription_id: 'sub_a', current_period_end: '2090-01-01T00:00:00Z' }]
const broken = { errors: { 'subscriptions.select': 'nedostupno' } }
const familyDown = subscriptions => {
  vi.stubEnv('PARENT_LINKING_V2_ENABLED', 'true')
  vi.stubEnv('PARENT_PORTAL_ENABLED', 'true')
  mocks.db = createLockedBillingDb({ subscriptions })
  mocks.db.rpc.mockResolvedValue({ data: null, error: { message: 'nedostupno' } })
}
async function expectRetry(response) {
  expect(response.status).toBe(503)
  expect(response.headers.get('Retry-After')).toBe('5')
  const body = await response.json()
  expect(body.code).toBe('TIER_UNAVAILABLE')
  expect(body).not.toHaveProperty('requiredTier')
  expect(JSON.stringify(body)).not.toMatch(/Nadogradi|Pro plan/)
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.track.mockClear()
  mocks.db = createLockedBillingDb()
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('greška baze nije besplatan plan', () => {
  it('ruta traži ponovni pokušaj, ne otvara pristup i ne bilježi ponudu', async () => {
    mocks.db = createLockedBillingDb({ subscriptions: paid('pro'), ...broken })
    await expectRetry(await requirePro(new Request('http://localhost')))
    await expectRetry(await requireStandardOrPro(new Request('http://localhost')))
    expect(mocks.track).not.toHaveBeenCalled()
  })

  it('stvarno besplatan korisnik i dalje dobiva 403 s ponudom', async () => {
    const response = await requirePro(new Request('http://localhost'))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'ENTITLEMENT_DENIED', requiredTier: 'pro', currentTier: 'free' })
    expect(mocks.track).toHaveBeenCalledTimes(1)
  })

  it('plaćeni korisnik prolazi kad baza radi', async () => {
    mocks.db = createLockedBillingDb({ subscriptions: paid('pro') })
    expect(await requirePro(new Request('http://localhost'))).toBeNull()
  })

  it('getUserTier za postojeće pozivatelje ostaje isti, loadUserTier javlja grešku', async () => {
    mocks.db = createLockedBillingDb({ subscriptions: paid('pro'), ...broken })
    expect(await getUserTier('u1')).toBe('free')
    await expect(loadUserTier('u1')).rejects.toMatchObject({ code: 'TIER_UNAVAILABLE', knownTier: 'free' })
  })
})

describe('kad padne samo provjera obiteljskog plana', () => {
  it('vlastiti Standard otvara Standard, a za Pro se traži ponovni pokušaj', async () => {
    familyDown(paid('starter'))
    expect(await requireStandardOrPro(new Request('http://localhost'))).toBeNull()
    await expectRetry(await requirePro(new Request('http://localhost')))
    expect(await getUserTier('u1')).toBe('starter')
    await expect(getUserEntitlements('u1')).rejects.toMatchObject({ code: 'TIER_UNAVAILABLE' })
  })

  it('vlastiti Pro ne ovisi o njoj', async () => {
    familyDown(paid('pro'))
    expect(await requirePro(new Request('http://localhost'))).toBeNull()
  })
})

describe('osvježavanje pretplate', () => {
  const call = (body = {}) => refresh(new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) }))
  beforeEach(() => {
    vi.stubEnv('BILLING_CHECKOUT_ENABLED', 'true')
    vi.stubEnv('BILLING_V2_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID', 'price_pro')
  })

  it('ne proglašava korisnika besplatnim zbog greške baze', async () => {
    mocks.db = createLockedBillingDb({ subscriptions: paid('pro'), ...broken })
    await expectRetry(await call())
  })

  it('bez vlastite pretplate i uz grešku obiteljskog plana traži ponovni pokušaj', async () => {
    familyDown([])
    await expectRetry(await call())
  })

  it('potvrđena kupnja ostaje potvrđena i kad naknadno čitanje prava padne', async () => {
    mocks.db = createLockedBillingDb({ profiles: [{ id: 'u1', plan_type: null, pro_expires_at: null }] })
    const from = mocks.db.from.getMockImplementation()
    // Pada samo čitanje prava, koje jedino traži stupac customer_id.
    mocks.db.from.mockImplementation(table => {
      const query = from(table)
      const { select } = query
      query.select = columns => {
        if (!columns?.includes('stripe_customer_id')) return select(columns)
        const failed = { eq: () => failed, in: async () => ({ data: null, error: { message: 'nedostupno' } }) }
        return failed
      }
      return query
    })
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ metadata: { user_id: 'u1' }, subscription: 'sub_a' })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_a', status: 'active', customer: 'cus_1', metadata: { user_id: 'u1' },
      items: { data: [{ price: { id: 'price_pro' }, current_period_end: 4_000_000_000 }] },
    })
    const response = await call({ session_id: 'cs_1' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ tier: 'pro', status: 'active', entitlements: null })
    expect(mocks.db.tables.profiles[0].plan_type).toBe('pro')
  })
})
