// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadPage } from './loadPage'

const mocks = vi.hoisted(() => ({ push: vi.fn(), user: null, search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, back: vi.fn() }), useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => ({ user: mocks.user, planType: null, isPaid: false, isPro: false }) }))
vi.mock('@/lib/billing/checkoutPlans', async original => ({ ...(await original()), CHECKOUT_UI_LIVE: true }))

import UpgradePrompt from '@/components/shared/UpgradePrompt'

beforeEach(() => { mocks.user = null; mocks.search = ''; mocks.push.mockClear() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const openPro = async () => { const Page = await loadPage('app/pro/page.js'); render(<Page />) }

it('/pro šalje godišnji Standard u checkout', async () => {
  mocks.user = { id: 'u1' }
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })))
  await openPro()
  fireEvent.click(screen.getByRole('button', { name: /Godišnje/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Uzmi Standard →' }))
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  expect(JSON.parse(fetch.mock.calls[0][1].body).plan).toBe('starter_god')
})

it('prijava čuva godišnju naplatu i odredište', async () => {
  mocks.search = 'billing=god&from=kalkulator'
  await openPro()
  fireEvent.click(screen.getAllByRole('button', { name: /Otključaj kalkulator/ })[0]) // prva kartica je Standard
  expect(mocks.push).toHaveBeenCalledWith(`/prijava?redirect=${encodeURIComponent('/pro?from=kalkulator&billing=yearly')}`)
})

it('/pretplata uz mjesečnu cijenu kaže koliko se godišnje naplaćuje odjednom', async () => {
  window.history.replaceState(null, '', '/pretplata?from=kalkulator')
  const Page = await loadPage('app/pretplata/page.js')
  const { container } = render(<Page />)
  const notes = [...container.querySelectorAll('.pricing-tier-yearly')].map(note => note.textContent)
  expect(notes).toHaveLength(2)
  expect(container.querySelector('.pricing-tier-yearly a').getAttribute('href')).toBe('/pro?billing=yearly&from=kalkulator')
  expect(notes[0]).toContain('3,75€/mj uz godišnju naplatu: 45 € odjednom, obnavlja se svake godine · ušteda 25%')
  expect(notes[1]).toContain('7,50€/mj uz godišnju naplatu: 90 € odjednom, obnavlja se svake godine · ušteda 25%')
})

it('poziv na nadogradnju navodi godišnju cijenu pravog plana', () => {
  const { container, rerender } = render(<UpgradePrompt target="starter" />)
  expect(container.textContent).toContain('ili godišnje: 45 € odjednom, obnavlja se svake godine')
  rerender(<UpgradePrompt target="pro" />)
  expect(container.textContent).toContain('ili godišnje: 90 € odjednom, obnavlja se svake godine')
})

it('/uspjeh nakon kupnje kaže kada se pretplata obnavlja', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200, json: async () => ({ tier: 'starter', status: 'active', periodEnd: '2027-12-26T12:00:00Z' }),
  })))
  window.history.replaceState(null, '', '/uspjeh?session_id=cs_1')
  const Page = await loadPage('app/uspjeh/page.js')
  render(<Page />)
  expect(await screen.findByText(/Pretplata se obnavlja 26\. ?12\. ?2027\./)).toBeTruthy()
})

it('/uspjeh za otkazanu pretplatu ne najavljuje obnovu', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, status: 200,
    json: async () => ({ tier: 'starter', status: 'active', periodEnd: '2027-12-26T12:00:00Z', endsAt: '2027-12-26T12:00:00Z' }),
  })))
  window.history.replaceState(null, '', '/uspjeh?session_id=cs_1')
  const Page = await loadPage('app/uspjeh/page.js')
  render(<Page />)
  expect(await screen.findByText(/vrijedi do 26\. ?12\. ?2027\./)).toBeTruthy()
  expect(screen.queryByText(/se obnavlja/)).toBeNull()
})
