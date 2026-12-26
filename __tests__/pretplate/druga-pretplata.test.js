import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBillingDb } from './bazaPretplata'

const mocks = vi.hoisted(() => ({ db: null, stripe: null }))
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], set: vi.fn() }) }))
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'ucenik@example.com' } } }) },
    from: table => mocks.db.from(table),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.db }))
vi.mock('@/lib/stripe', () => ({ getStripe: () => mocks.stripe }))
vi.mock('@/lib/analytics/paywallEvents', () => ({
  PAYWALL_EVENTS: {}, trackPaywallEventServer: vi.fn(() => Promise.resolve()),
}))

/** Stripe u memoriji: sesije, pretplate i kupci, s idempotentnom izradom kupca. */
function createStripe({ subscriptions = [], customers = [] } = {}) {
  const sessions = []
  const byKey = new Map()
  return {
    state: { sessions, subscriptions, customers },
    customers: {
      list: vi.fn(async ({ email }) => ({ data: customers.filter(c => c.email === email) })),
      retrieve: vi.fn(async id => customers.find(c => c.id === id)),
      create: vi.fn(async (data, options) => {
        const key = options?.idempotencyKey
        if (key && byKey.has(key)) return byKey.get(key)
        const customer = { id: `cus_${customers.length + 1}`, ...data }
        customers.push(customer)
        if (key) byKey.set(key, customer)
        return customer
      }),
    },
    checkout: {
      sessions: {
        create: vi.fn(async ({ customer }) => {
          const session = { id: `cs_${sessions.length + 1}`, customer, status: 'open', created: 1 }
          sessions.push(session)
          return { ...session, url: `https://checkout.stripe.com/${session.id}` }
        }),
        list: vi.fn(async ({ customer }) => ({ data: sessions.filter(s => s.customer === customer && s.status === 'open').map(s => ({ ...s })) })),
        retrieve: vi.fn(async id => ({ ...sessions.find(s => s.id === id) })),
        expire: vi.fn(async id => {
          const session = sessions.find(s => s.id === id)
          if (session.status !== 'open') throw new Error('Session is not open')
          session.status = 'expired'
          return session
        }),
      },
    },
    subscriptions: { list: vi.fn(async ({ customer }) => ({ data: subscriptions.filter(s => s.customer === customer) })) },
  }
}

let POST
const buy = (plan = 'pro') => POST(new Request('http://localhost/api/checkout', { method: 'POST', body: JSON.stringify({ plan }) }))
const openSessions = () => mocks.stripe.state.sessions.filter(s => s.status === 'open')
const row = (status, id = 'sub_a') => ({ user_id: 'u1', status, stripe_customer_id: 'cus_1', stripe_subscription_id: id })

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubEnv('BILLING_CHECKOUT_ENABLED', 'true')
  vi.stubEnv('BILLING_V2_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_MONTHLY_PRICE_ID', 'price_starter')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID', 'price_starter_god')
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID', 'price_pro')
  vi.resetModules()
  ;({ POST } = await import('@/app/api/checkout/route'))
  mocks.db = createBillingDb()
  mocks.stripe = createStripe()
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('zaštita od druge pretplate', () => {
  it('godišnji Standard kupuje se po svojoj cijeni, a odustajanje vraća na godišnji prikaz', async () => {
    expect((await buy('starter_god')).status).toBe(200)
    const [session] = mocks.stripe.checkout.sessions.create.mock.calls[0]
    expect(session.line_items).toEqual([{ price: 'price_starter_god', quantity: 1 }])
    expect(session.metadata.plan).toBe('starter_god')
    expect(session.cancel_url).toContain('billing=yearly')
    await buy('starter')
    expect(mocks.stripe.checkout.sessions.create.mock.calls[1][0].cancel_url).not.toContain('billing')
  })

  it('bez postavljene Stripe cijene godišnji Standard se ne prodaje', async () => {
    vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID', '')
    vi.resetModules()
    ;({ POST } = await import('@/app/api/checkout/route'))
    expect((await buy('starter_god')).status).toBe(400)
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled()
  })

  it.each([
    ['mjesečnog Standarda', 'price_starter'],
    ['Pro plana', 'price_pro'],
  ])('godišnji Standard s cijenom %s zaustavlja svaku kupnju', async (_, duplicate) => {
    vi.stubEnv('NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID', duplicate)
    vi.resetModules()
    ;({ POST } = await import('@/app/api/checkout/route'))
    for (const plan of ['starter', 'starter_god', 'pro']) expect((await buy(plan)).status).toBe(500)
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled()
  })

  it('prva kupnja prolazi', async () => {
    const response = await buy()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ url: 'https://checkout.stripe.com/cs_1' })
    expect(openSessions()).toHaveLength(1)
  })

  it.each([
    ['naplata u kašnjenju', [row('past_due')]],
    ['dva aktivna retka', [row('active'), row('active', 'sub_b')]],
  ])('%s: ne otvara novi checkout', async (_, subscriptions) => {
    mocks.db = createBillingDb({ subscriptions })
    const response = await buy()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'ALREADY_SUBSCRIBED' })
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled()
  })

  it('greška baze zaustavlja checkout', async () => {
    mocks.db = createBillingDb({ errors: { 'subscriptions.select': 'nedostupno' } })
    expect((await buy()).status).toBe(500)
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled()
  })

  it.each(['active', 'past_due', 'unpaid', 'paused'])('pretplata %s u Stripeu, a još ne u bazi, zaustavlja checkout', async status => {
    mocks.stripe = createStripe({
      customers: [{ id: 'cus_1', email: 'ucenik@example.com', metadata: { user_id: 'u1' } }],
      subscriptions: [{ customer: 'cus_1', status }],
    })
    const response = await buy()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'ALREADY_SUBSCRIBED' })
    expect(openSessions()).toHaveLength(0)
  })

  it('otkazana pretplata dopušta novu kupnju', async () => {
    mocks.db = createBillingDb({ subscriptions: [row('inactive')] })
    mocks.stripe = createStripe({
      customers: [{ id: 'cus_1', email: 'ucenik@example.com', metadata: { user_id: 'u1' } }],
      subscriptions: [{ customer: 'cus_1', status: 'canceled' }],
    })
    expect((await buy()).status).toBe(200)
  })

  it('novi checkout gasi raniji, za istog kupca', async () => {
    await buy('starter')
    await buy('pro')
    expect(mocks.stripe.state.customers).toHaveLength(1)
    expect(openSessions().map(s => s.id)).toEqual(['cs_2'])
  })

  it('istodobni checkouti ostavljaju točno jednu otvorenu sesiju i samo nju vraćaju', async () => {
    const responses = await Promise.all([buy('starter'), buy('pro'), buy('pro')])
    expect(mocks.stripe.state.customers).toHaveLength(1)
    expect(openSessions()).toHaveLength(1)
    const won = responses.filter(({ status }) => status === 200)
    expect(won).toHaveLength(1)
    expect((await won[0].json()).url).toContain(openSessions()[0].id)
    expect(responses.filter(({ status }) => status === 409)).toHaveLength(2)
  })

  it('starija sesija koja je upravo plaćena zaustavlja novu', async () => {
    await buy('starter')
    mocks.stripe.checkout.sessions.expire.mockImplementationOnce(async () => {
      mocks.stripe.state.sessions[0].status = 'complete'
      throw new Error('Session is not open')
    })
    const response = await buy('pro')
    expect(response.status).toBe(409)
    expect(openSessions()).toHaveLength(0)
  })

  it('kad provjera u Stripeu ne uspije, korisnik ne dobiva poveznicu', async () => {
    mocks.stripe.subscriptions.list.mockRejectedValue(new Error('mreža'))
    const response = await buy()
    expect(response.status).toBe(409)
    expect(await response.json()).not.toHaveProperty('url')
    expect(openSessions()).toHaveLength(0)
  })
})

describe('Stripe kupac', () => {
  const seed = () => { mocks.db = createBillingDb({ subscriptions: [row('inactive')] }) }

  it('privremena greška Stripea ne stvara drugog kupca', async () => {
    seed()
    mocks.stripe.customers.retrieve.mockRejectedValue(new Error('mreža'))
    expect((await buy()).status).toBe(500)
    expect(mocks.stripe.customers.create).not.toHaveBeenCalled()
  })

  it('kupca koji više ne postoji zamjenjuje novim', async () => {
    seed()
    mocks.stripe.customers.retrieve.mockRejectedValue(Object.assign(new Error('nema'), { code: 'resource_missing' }))
    expect((await buy()).status).toBe(200)
    expect(mocks.stripe.customers.create).toHaveBeenCalledTimes(1)
  })

  it('ne preuzima tuđeg kupca s istom adresom', async () => {
    mocks.stripe = createStripe({ customers: [{ id: 'cus_tudi', email: 'ucenik@example.com', metadata: { user_id: 'u2' } }] })
    await buy()
    expect(openSessions()[0].customer).not.toBe('cus_tudi')
  })
})
