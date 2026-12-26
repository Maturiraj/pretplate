// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadPage } from './loadPage'

const mocks = vi.hoisted(() => ({
  user: { id: 'u1' }, result: { data: [], error: null }, filters: [], create: vi.fn(), push: vi.fn(), auth: {},
}))
vi.mock('@/lib/stripe', () => ({ getStripe: () => ({ billingPortal: { sessions: { create: mocks.create } } }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user }, error: null }) },
    from: table => {
      if (table !== 'subscriptions') throw new Error(`Stupac kupca ne postoji u ${table}`)
      const query = {}
      for (const method of ['select', 'eq', 'not', 'order']) {
        query[method] = (...args) => { mocks.filters.push([method, ...args]); return query }
      }
      query.then = resolve => resolve(mocks.result)
      return query
    },
  }),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }), useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => mocks.auth }))

import * as route from '@/app/api/stripe/portal/route'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.user = { id: 'u1' }
  mocks.filters = []
  mocks.result = { data: [], error: null }
  mocks.create.mockResolvedValue({ url: 'https://billing.stripe.com/p/1' })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('POST /api/stripe/portal', () => {
  it('otvara portal za kupca iz pretplata, a tekuća pretplata ima prednost', async () => {
    mocks.result = { data: [{ stripe_customer_id: 'cus_stari', status: 'inactive' }, { stripe_customer_id: 'cus_tekuci', status: 'past_due' }], error: null }
    const response = await route.POST()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ url: 'https://billing.stripe.com/p/1' })
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_tekuci' }))
    expect(mocks.filters).toContainEqual(['eq', 'user_id', 'u1'])
  })

  it.each([
    ['bez prijave', () => { mocks.user = null }, 401, 'UNAUTHENTICATED'],
    ['bez pretplate', () => {}, 404, 'NO_SUBSCRIPTION'],
    ['kad čitanje ne uspije', () => { mocks.result = { data: null, error: { message: 'x' } } }, 500, 'PORTAL_UNAVAILABLE'],
  ])('%s vraća jasnu grešku', async (_, arrange, status, code) => {
    arrange()
    const response = await route.POST()
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ code, error: expect.any(String) })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it.each([
    ['dopuštenu putanju poštuje', '{"returnTo":"/roditelji/postavke"}', '/roditelji/postavke'],
    ['bez tijela', undefined, '/pro'],
    ['neispravan JSON', '{', '/pro'],
    ['JSON null', 'null', '/pro'],
    ['vanjsku adresu odbija', '{"returnTo":"https://primjer.hr"}', '/pro'],
    ['adresu bez protokola odbija', '{"returnTo":"//primjer.hr"}', '/pro'],
    ['nastavak domene odbija', '{"returnTo":".primjer.hr"}', '/pro'],
    ['nedopuštenu internu putanju odbija', '{"returnTo":"/roditelji/postavke/../x"}', '/pro'],
    ['polje odbija', '{"returnTo":["/roditelji/postavke"]}', '/pro'],
  ])('povratak: %s', async (_, body, path) => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://maturiraj.hr')
    mocks.result = { data: [{ stripe_customer_id: 'cus_1', status: 'active' }], error: null }
    const response = await route.POST(new Request('http://localhost/api/stripe/portal', { method: 'POST', body }))
    vi.unstubAllEnvs()
    expect(response.status).toBe(200)
    expect(mocks.create).toHaveBeenCalledWith({ customer: 'cus_1', return_url: `https://maturiraj.hr${path}` })
  })

  it('nema GET', () => expect(route.GET).toBeUndefined())
})

describe('/pro i upravljanje pretplatom', () => {
  const open = async (auth, status, body) => {
    mocks.auth = auth
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: status < 400, status, json: async () => body })))
    const ProPage = await loadPage('app/pro/page.js')
    render(<ProPage />)
  }

  it('prikazuje grešku portala', async () => {
    await open({ user: { id: 'u1' }, planType: 'pro', isPaid: true, isPro: true }, 404, { error: 'Na ovom računu nema pretplate.' })
    fireEvent.click(screen.getByRole('button', { name: 'Upravljaj pretplatom →' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Na ovom računu nema pretplate.')
  })

  it('pretplatnik na Standard može otvoriti portal', async () => {
    await open({ user: { id: 'u1' }, planType: 'starter', isPaid: true, isPro: false }, 500, {})
    expect(screen.getByText('Imaš aktivan Standard plan')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Upravljaj planom →' }))
    await screen.findByRole('alert')
    expect(fetch).toHaveBeenCalledWith('/api/stripe/portal', { method: 'POST' })
  })

  it('korisnik čija naplata kasni i dalje može otkazati', async () => {
    await open({ user: { id: 'u1' }, planType: null, isPaid: false, isPro: false }, 401, {})
    fireEvent.click(screen.getByRole('button', { name: /ili je otkaži/ }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/prijava?redirect=/pro'))
  })
})
