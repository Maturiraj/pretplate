import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLockedBillingDb } from './bazaFunkcije'

const mocks = vi.hoisted(() => ({
  db: null,
  stripe: {
    webhooks: { constructEvent: vi.fn() },
    subscriptions: { retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn() },
    customers: { retrieve: vi.fn() },
  },
}))
vi.mock('@/lib/stripe', () => ({ getStripe: () => mocks.stripe }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db }))
vi.mock('@/lib/analytics/paywallEvents', () => ({
  PAYWALL_EVENTS: {}, trackPaywallEventServer: vi.fn(() => Promise.resolve()),
}))

import { POST } from '@/app/api/webhook/route'
import { deactivateSubscription, getUserTier, syncSubscriptionToSupabase } from '@/lib/billing/subscriptions'

const FUTURE = 4_000_000_000
const iso = seconds => new Date(seconds * 1000).toISOString()

const stripeSub = ({ id = 'sub_a', price = 'price_pro', status = 'active', plan = 'pro', end = FUTURE } = {}) => ({
  id, status, customer: 'cus_1',
  metadata: { user_id: 'u1', plan },
  items: { data: [{ price: { id: price }, current_period_end: end }] },
})
const row = (id, plan, overrides = {}) => ({
  user_id: 'u1', plan, status: 'active', stripe_customer_id: 'cus_1',
  stripe_subscription_id: id, current_period_end: iso(FUTURE), updated_at: '2026-01-01T00:00:00Z', ...overrides,
})
const profile = (plan = null) => ({ id: 'u1', plan_type: plan, pro_expires_at: plan ? iso(FUTURE) : null })
const planNow = () => mocks.db.tables.profiles[0].plan_type

function useDb(seed) {
  mocks.db = createLockedBillingDb(seed)
}
function deliver(type, object) {
  mocks.stripe.webhooks.constructEvent.mockReturnValueOnce({ id: 'evt_1', type, data: { object } })
  return POST(new Request('http://localhost/api/webhook', { method: 'POST', headers: { 'stripe-signature': 's' }, body: '{}' }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('BILLING_V2_ENABLED', 'true')
  vi.stubEnv('PARENT_PORTAL_ENABLED', '')
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_MONTHLY_PRICE_ID', 'price_starter')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID', 'price_starter_god')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID', 'price_pro')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PRO_YEARLY_PRICE_ID', 'price_pro_god')
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('promjena plana', () => {
  it.each([
    ['nadogradnja', 'price_pro', 'starter', 'pro'],
    ['prelazak na niži plan', 'price_starter', 'pro', 'starter'],
  ])('%s: vrijedi cijena, ne metadata s kupnje', async (_, price, metadataPlan, expected) => {
    useDb({ subscriptions: [row('sub_a', metadataPlan)], profiles: [profile(metadataPlan)] })
    const changed = stripeSub({ price, plan: metadataPlan })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(changed)

    expect((await deliver('customer.subscription.updated', changed)).status).toBe(200)
    expect(planNow()).toBe(expected)
    expect(mocks.db.tables.subscriptions[0].plan).toBe(expected)
  })

  it('checkout potvrđuje i kad se metadata plana razilazi', async () => {
    useDb({ profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub({ price: 'price_starter', plan: 'pro' }))
    const response = await deliver('checkout.session.completed', {
      mode: 'subscription', subscription: 'sub_a', metadata: { user_id: 'u1', plan: 'starter' },
    })
    expect(response.status).toBe(200)
    expect(planNow()).toBe('starter')
  })

  it('nepoznata cijena ne daje pristup', async () => {
    useDb({ profiles: [profile()] })
    const unknown = stripeSub({ price: 'price_nepoznat' })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(unknown)
    expect((await deliver('customer.subscription.updated', unknown)).status).toBe(503)
    expect(planNow()).toBeNull()
    expect(mocks.db.tables.subscriptions).toHaveLength(0)
  })
})

describe('godišnji Standard', () => {
  const YEAR = 365 * 24 * 3600
  const inYear = Math.floor(Date.now() / 1000) + YEAR
  const yearly = (overrides = {}) => stripeSub({ price: 'price_starter_god', plan: 'starter_god', end: inYear, ...overrides })
  const update = async current => {
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(current)
    return (await deliver('customer.subscription.updated', current)).status
  }

  it('kupnja daje Standard na godinu dana, bez Pro prava', async () => {
    useDb({ profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(yearly())
    const response = await deliver('checkout.session.completed', {
      mode: 'subscription', subscription: 'sub_a', metadata: { user_id: 'u1', plan: 'starter_god' },
    })
    expect(response.status).toBe(200)
    expect(mocks.db.tables.profiles[0]).toMatchObject({ plan_type: 'starter', pro_expires_at: iso(inYear) })
    expect(mocks.db.tables.subscriptions[0]).toMatchObject({ plan: 'starter', current_period_end: iso(inYear) })
    expect(await getUserTier('u1')).toBe('starter')
  })

  it('obnova produljuje istek, a bez nje pristup prestaje', async () => {
    useDb({ profiles: [profile()] })
    expect(await update(yearly({ end: 1 }))).toBe(200)
    expect(await getUserTier('u1')).toBe('free')
    expect(await update(yearly())).toBe(200)
    expect(mocks.db.tables.profiles[0].pro_expires_at).toBe(iso(inYear))
    expect(await getUserTier('u1')).toBe('starter')
  })

  it('otkaz na kraju razdoblja čuva pristup do isteka, a kraj pretplate ga ukida', async () => {
    useDb({ profiles: [profile()] })
    expect(await update({ ...yearly(), cancel_at_period_end: true })).toBe(200)
    expect(planNow()).toBe('starter')
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(yearly({ status: 'canceled' }))
    expect((await deliver('customer.subscription.deleted', yearly({ status: 'canceled' }))).status).toBe(200)
    expect(planNow()).toBeNull()
  })

  it.each([
    ['godišnji Standard → mjesečni Standard', 'price_starter_god', 'price_starter', 'starter'],
    ['mjesečni Standard → godišnji Standard', 'price_starter', 'price_starter_god', 'starter'],
    ['godišnji Standard → mjesečni Pro', 'price_starter_god', 'price_pro', 'pro'],
    ['godišnji Standard → godišnji Pro', 'price_starter_god', 'price_pro_god', 'pro'],
    ['godišnji Pro → godišnji Standard', 'price_pro_god', 'price_starter_god', 'starter'],
  ])('%s', async (_, before, after, expected) => {
    useDb({ profiles: [profile()] })
    expect(await update(yearly({ price: before }))).toBe(200)
    const end = inYear + 1000
    // Metadata ostaje iz prve kupnje; odlučuje cijena.
    expect(await update(yearly({ price: after, end }))).toBe(200)
    expect(planNow()).toBe(expected)
    expect(mocks.db.tables.profiles[0].pro_expires_at).toBe(iso(end))
    expect(mocks.db.tables.subscriptions).toHaveLength(1)
  })
})

describe('više pretplata', () => {
  it('otkaz jedne zadržava plan druge aktivne', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro'), row('sub_b', 'starter')], profiles: [profile('pro')] })
    await deactivateSubscription('sub_a')
    expect(planNow()).toBe('starter')
    await deactivateSubscription('sub_b')
    expect(planNow()).toBeNull()
    expect(mocks.db.tables.profiles[0].pro_expires_at).toBeNull()
  })

  it('sinkronizacija neaktivne ili niže pretplate ne briše viši plan', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro')], profiles: [profile('pro')] })
    await syncSubscriptionToSupabase('u1', stripeSub({ id: 'sub_b', price: 'price_starter', status: 'past_due' }))
    expect(planNow()).toBe('pro')
    await syncSubscriptionToSupabase('u1', stripeSub({ id: 'sub_b', price: 'price_starter' }))
    expect(planNow()).toBe('pro')
  })

  it('istekli Pro ne prekriva važeći Standard', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro', { current_period_end: iso(1) })], profiles: [profile('pro')] })
    await syncSubscriptionToSupabase('u1', stripeSub({ id: 'sub_b', price: 'price_starter' }))
    expect(planNow()).toBe('starter')
  })

  it('poslužitelj računa isti plan kao profil', async () => {
    useDb({
      subscriptions: [row('sub_a', 'pro'), row('sub_b', 'starter', { updated_at: '2026-06-01T00:00:00Z' })],
      profiles: [profile('pro')],
    })
    expect(await getUserTier('u1')).toBe('pro')
    expect(await getUserTier('drugi')).toBe('free')
  })

  it('greška baze pri otkazu ne prolazi tiho', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro')], profiles: [profile('pro')], rpcErrors: { deactivate_subscription: 'nedostupno' } })
    await expect(deactivateSubscription('sub_a')).rejects.toThrow(/nedostupno/)
    expect(mocks.db.tables.subscriptions[0].status).toBe('active')
  })
})

describe('zakašnjeli događaji', () => {
  it.each(['customer.subscription.created', 'customer.subscription.updated'])('%s nakon otkaza ne vraća plan', async type => {
    useDb({ subscriptions: [row('sub_a', 'pro', { status: 'inactive' })], profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub({ status: 'canceled' }))
    expect((await deliver(type, stripeSub())).status).toBe(200)
    expect(planNow()).toBeNull()
    expect(mocks.db.tables.subscriptions[0].status).toBe('inactive')
  })

  it('otkaz vrijedi i kad cijena više nije na popisu', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro')], profiles: [profile('pro')] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub({ status: 'canceled', price: 'price_stara' }))
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(200)
    expect(planNow()).toBeNull()
  })

  it('kad Stripe nije dostupan, traži ponovnu dostavu i ne mijenja pravo', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro')], profiles: [profile('pro')] })
    mocks.stripe.subscriptions.retrieve.mockRejectedValue(new Error('mreža'))
    expect((await deliver('customer.subscription.updated', stripeSub({ status: 'past_due' }))).status).toBe(503)
    expect(planNow()).toBe('pro')
  })

  it('otkaz koji stigne tijekom obrade starijeg događaja ostaje na snazi', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro')], profiles: [profile('pro')] })
    mocks.stripe.subscriptions.retrieve
      .mockImplementationOnce(async () => {
        await deactivateSubscription('sub_a')
        return stripeSub()
      })
      .mockResolvedValue(stripeSub({ status: 'canceled' }))
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(200)
    expect(planNow()).toBeNull()
    expect(mocks.db.tables.subscriptions[0].status).toBe('inactive')
  })

  it('neplaćena pretplata gubi pravo i kad cijena nije na popisu', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro')], profiles: [profile('pro')] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub({ status: 'unpaid', price: 'price_stara' }))
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(200)
    expect(planNow()).toBeNull()
  })
})

describe('istodobni i ponovljeni događaji', () => {
  it('upis ide samo kroz funkcije baze', async () => {
    useDb({ profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    await deliver('customer.subscription.updated', stripeSub())
    expect(mocks.db.from).not.toHaveBeenCalled()
    expect(mocks.db.rpc).toHaveBeenCalledWith('apply_subscription_state', {
      p_user_id: 'u1', p_subscription_id: 'sub_a', p_customer_id: 'cus_1',
      p_plan: 'pro', p_status: 'active', p_period_end: iso(FUTURE),
    })
  })

  it('istodobni događaji dviju pretplata ostavljaju bolji plan', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro'), row('sub_b', 'starter')], profiles: [profile('pro')] })
    const state = { sub_a: stripeSub({ status: 'canceled' }), sub_b: stripeSub({ id: 'sub_b', price: 'price_starter' }) }
    mocks.stripe.subscriptions.retrieve.mockImplementation(async id => state[id])
    const responses = await Promise.all([
      deliver('customer.subscription.deleted', state.sub_a),
      deliver('customer.subscription.updated', state.sub_b),
    ])
    expect(responses.map(({ status }) => status)).toEqual([200, 200])
    expect(planNow()).toBe('starter')
  })

  it('ponovljeni događaj ne dodaje redak i ne mijenja plan', async () => {
    useDb({ profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    for (let i = 0; i < 3; i += 1) expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(200)
    expect(mocks.db.tables.subscriptions).toHaveLength(1)
    expect(planNow()).toBe('pro')
  })

  it('pretplata ne prelazi drugom korisniku', async () => {
    useDb({ subscriptions: [row('sub_a', 'pro', { user_id: 'u2' })], profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(503)
    expect(planNow()).toBeNull()
    expect(mocks.stripe.subscriptions.cancel).not.toHaveBeenCalled()
  })
})

describe('obrisani korisnik', () => {
  const checkout = { mode: 'subscription', subscription: 'sub_a', metadata: { user_id: 'u1', plan: 'pro' } }

  it.each([
    ['customer.subscription.updated', stripeSub(), {}],
    ['customer.subscription.updated', stripeSub(), { status: 'past_due' }],
    ['customer.subscription.updated', stripeSub(), { price: 'price_nepoznat' }],
    ...['past_due', 'unpaid', 'paused', 'incomplete'].map(status =>
      ['customer.subscription.updated', stripeSub(), { status, price: 'price_nepoznat' }]),
    ['checkout.session.completed', checkout, {}],
  ])('%s otkazuje pretplatu u Stripeu (%#)', async (type, object, current) => {
    useDb({ deletedUsers: ['u1'] })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub(current))
    expect((await deliver(type, object)).status).toBe(200)
    expect(mocks.stripe.subscriptions.cancel).toHaveBeenCalledExactlyOnceWith('sub_a')
    expect(mocks.stripe.subscriptions.update).not.toHaveBeenCalled()
    expect(mocks.db.tables.subscriptions).toHaveLength(0)
  })

  it.each(['customer.subscription.deleted', 'customer.subscription.updated'])('%s nakon otkaza ne pada i ne otkazuje ponovno', async type => {
    useDb({ deletedUsers: ['u1'] })
    const ended = stripeSub({ status: 'canceled' })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(ended)
    expect((await deliver(type, ended)).status).toBe(200)
    expect(mocks.stripe.subscriptions.cancel).not.toHaveBeenCalled()
  })

  it.each([
    ['korisnik postoji, a profil nedostaje', async () => ({ data: { user: { id: 'u1' } }, error: null })],
    ['provjera računa nije uspjela', async () => ({ data: { user: null }, error: { status: 500, code: 'unexpected_failure' } })],
    ['404 bez potvrde da korisnika nema', async () => ({ data: { user: null }, error: { status: 404 } })],
    ['provjera računa je prekinuta', async () => { throw new Error('mreža') }],
  ])('%s: ne otkazuje, nego traži ponovnu dostavu', async (_, getUserById) => {
    useDb({})
    mocks.db.auth.admin.getUserById = vi.fn(getUserById)
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(503)
    expect(mocks.stripe.subscriptions.cancel).not.toHaveBeenCalled()
  })

  it('pretplatu koja u bazi pripada drugom korisniku ne otkazuje', async () => {
    useDb({ deletedUsers: ['u1'], subscriptions: [row('sub_a', 'pro', { user_id: 'u2' })], profiles: [{ id: 'u2', plan_type: 'pro' }] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(503)
    expect(mocks.stripe.subscriptions.cancel).not.toHaveBeenCalled()
    expect(planNow()).toBe('pro')
  })

  it('kad se redak pretplate ne može pročitati, ne otkazuje', async () => {
    useDb({ deletedUsers: ['u1'], errors: { 'subscriptions.select': 'nedostupno' } })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(503)
    expect(mocks.stripe.subscriptions.cancel).not.toHaveBeenCalled()
  })

  it('postojećem korisniku ne otkazuje neplaćenu pretplatu koje nema u bazi', async () => {
    useDb({ profiles: [profile()] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub({ status: 'unpaid', price: 'price_nepoznat' }))
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(200)
    expect(mocks.stripe.subscriptions.cancel).not.toHaveBeenCalled()
  })

  it('kad otkaz u Stripeu ne uspije, traži ponovnu dostavu', async () => {
    useDb({ deletedUsers: ['u1'] })
    mocks.stripe.subscriptions.retrieve.mockResolvedValue(stripeSub())
    mocks.stripe.subscriptions.cancel.mockRejectedValueOnce(new Error('mreža'))
    expect((await deliver('customer.subscription.updated', stripeSub())).status).toBe(503)
  })
})
