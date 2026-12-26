// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadPage } from './loadPage'

const checkout = vi.hoisted(() => ({ live: true }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ back: vi.fn() }) }))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => ({ planType: null }) }))
vi.mock('@/lib/billing/checkoutPlans', () => ({
  get CHECKOUT_UI_LIVE() { return checkout.live },
  CHECKOUT_UNAVAILABLE_COPY: 'Naplata je ugašena.',
}))

const respond = (status, body) => vi.fn(async () => ({ ok: status < 400, status, json: async () => body }))
let assign

async function buyPro(fetchMock, search = '') {
  vi.stubGlobal('fetch', fetchMock)
  window.history.replaceState(null, '', `/pretplata${search}`)
  const Page = await loadPage('app/pretplata/page.js')
  render(<Page />)
  fireEvent.click(screen.getByRole('button', { name: 'Pretplati se na Pro' }))
}

beforeEach(() => {
  checkout.live = true
  assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  vi.stubGlobal('alert', vi.fn())
})
afterEach(() => {
  cleanup()
  expect(alert).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('dok je naplata ugašena, poruku prikazuje na stranici i ne zove checkout', async () => {
  checkout.live = false
  const fetchMock = respond(200, {})
  await buyPro(fetchMock)
  expect(screen.getByRole('alert').textContent).toContain('Naplata je ugašena.')
  expect(fetchMock).not.toHaveBeenCalled()
  expect(screen.queryByText(/Stripe Checkout uskoro/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Zatvori poruku' }))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('šalje valjani "from" i otvara checkout', async () => {
  const fetchMock = respond(200, { url: 'https://checkout.stripe.com/x' })
  await buyPro(fetchMock, '?from=kalkulator')
  await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.com/x'))
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ plan: 'pro', from: 'kalkulator' })
})

it('neprijavljenog vodi na prijavu s povratkom', async () => {
  await buyPro(respond(401, { error: 'Nisi prijavljen' }), '?from=kalkulator')
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/prijava?redirect=%2Fpretplata%3Ffrom%3Dkalkulator'))
})

it('nepoznati "from" ne prenosi dalje', async () => {
  const fetchMock = respond(401, {})
  await buyPro(fetchMock, '?from=https://primjer.hr')
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/prijava?redirect=%2Fpretplata'))
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ plan: 'pro' })
})

it('postojećeg pretplatnika upućuje na upravljanje', async () => {
  await buyPro(respond(409, { error: 'Već imaš pretplatu.', code: 'ALREADY_SUBSCRIBED' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Već imaš pretplatu.')
  expect(screen.getByRole('link', { name: 'Upravljaj pretplatom' }).getAttribute('href')).toBe('/pro')
})

it('prekid veze ne ostavlja stranicu bez odgovora', async () => {
  await buyPro(vi.fn(async () => { throw new TypeError('mreža') }))
  expect((await screen.findByRole('alert')).textContent).toContain('Nema veze')
})
