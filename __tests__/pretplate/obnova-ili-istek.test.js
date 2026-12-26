import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLockedBillingDb } from './bazaFunkcije'

const mocks = vi.hoisted(() => ({ db: null, stripe: { subscriptions: { retrieve: vi.fn() } } }))
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], set: vi.fn() }) }))
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db }))
vi.mock('@/lib/stripe', () => ({ getStripe: () => mocks.stripe }))
vi.mock('@/lib/analytics/paywallEvents', () => ({
  PAYWALL_EVENTS: {}, trackPaywallEventServer: vi.fn(() => Promise.resolve()),
}))

import { POST } from '@/app/api/billing/refresh/route'

const END = 4_000_000_000
const EARLIER = END - 1000
const iso = seconds => new Date(seconds * 1000).toISOString()

beforeEach(() => {
  vi.stubEnv('BILLING_CHECKOUT_ENABLED', 'true')
  vi.stubEnv('BILLING_V2_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID', 'price_starter_god')
  mocks.db = createLockedBillingDb({
    profiles: [{ id: 'u1', plan_type: 'starter', pro_expires_at: iso(END) }],
    subscriptions: [{
      user_id: 'u1', plan: 'starter', status: 'active', stripe_customer_id: 'cus_1',
      stripe_subscription_id: 'sub_a', current_period_end: iso(END), updated_at: '2026-01-01T00:00:00Z',
    }],
  })
})
afterEach(() => { vi.unstubAllEnvs() })

it.each([
  ['aktivna pretplata se obnavlja', {}, null],
  ['otkazana na kraju razdoblja istječe s njim', { cancel_at_period_end: true }, iso(END)],
  ['otkazana na određeni dan istječe tada', { cancel_at: EARLIER }, iso(EARLIER)],
])('%s', async (_, cancellation, endsAt) => {
  mocks.stripe.subscriptions.retrieve.mockResolvedValue({
    id: 'sub_a', status: 'active', customer: 'cus_1', metadata: { user_id: 'u1' },
    items: { data: [{ price: { id: 'price_starter_god' }, current_period_end: END }] }, ...cancellation,
  })
  const response = await POST(new Request('http://localhost/api/billing/refresh', { method: 'POST', body: '{}' }))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ tier: 'starter', status: 'active', periodEnd: iso(END), endsAt })
})
