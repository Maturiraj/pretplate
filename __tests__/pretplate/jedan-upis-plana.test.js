import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLockedBillingDb } from './bazaFunkcije'

// Izvor plana je tablica subscriptions, a profil je samo kopija. Obje mijenja jedna
// funkcija baze pod zaključavanjem. Dva odvojena upisa opet bi dopustila krivi plan.
const DIRS = ['lib/billing', 'app/api/billing', 'app/api/checkout', 'app/api/stripe', 'app/api/webhook']
const files = DIRS.flatMap(dir => readdirSync(dir, { recursive: true })
  .filter(name => /\.(js|mjs)$/.test(name)).map(name => join(dir, name)))

it.each(files)('%s ne upisuje izravno u subscriptions ni profiles', file => {
  const source = readFileSync(file, 'utf8')
  expect(source).not.toMatch(/\.from\(\s*['"`](?:subscriptions|profiles)['"`]\s*\)\s*\.(?:insert|upsert|update|delete)\(/)
})

const mocks = vi.hoisted(() => ({ db: null }))
vi.mock('@/lib/stripe', () => ({ getStripe: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db }))

import { hasLiveSubscription } from '@/lib/billing/checkoutGuard'
import { deactivateSubscription, getUserTier, syncSubscriptionToSupabase } from '@/lib/billing/subscriptions'

describe('svaka promjena je jedan poziv baze', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID', 'price_pro')
    mocks.db = createLockedBillingDb({ profiles: [{ id: 'u1', plan_type: null }] })
  })
  afterEach(() => vi.unstubAllEnvs())

  it('upis i otkaz mijenjaju pretplatu i profil bez drugih upita', async () => {
    await syncSubscriptionToSupabase('u1', {
      id: 'sub_a', customer: 'cus_1', status: 'active',
      items: { data: [{ price: { id: 'price_pro' }, current_period_end: 4_000_000_000 }] },
    })
    expect(mocks.db.tables.profiles[0].plan_type).toBe('pro')
    await deactivateSubscription('sub_a')
    expect(mocks.db.tables.profiles[0].plan_type).toBeNull()

    expect(mocks.db.rpc.mock.calls.map(([name]) => name)).toEqual(['apply_subscription_state', 'deactivate_subscription'])
    expect(mocks.db.from).not.toHaveBeenCalled()
  })
  it('druga pretplata istog plana čeka, a preuzima kad prva prestane', async () => {
    const pro = (id, end) => syncSubscriptionToSupabase('u1', {
      id, customer: 'cus_1', status: 'active',
      items: { data: [{ price: { id: 'price_pro' }, current_period_end: end }] },
    })
    const statuses = () => Object.fromEntries(mocks.db.tables.subscriptions.map(sub => [sub.stripe_subscription_id, sub.status]))
    await pro('sub_a', 4_000_000_000)
    await pro('sub_b', 4_100_000_000)
    expect(statuses()).toEqual({ sub_a: 'held', sub_b: 'active' })

    await deactivateSubscription('sub_b')
    expect(statuses()).toEqual({ sub_a: 'active', sub_b: 'inactive' })
    expect(await getUserTier('u1')).toBe('pro')
    // Pretplata koja je čekala i dalje sprječava novu kupnju.
    expect(await hasLiveSubscription('u1', mocks.db)).toBe(true)
  })
})
