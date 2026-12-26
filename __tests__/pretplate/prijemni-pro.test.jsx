// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { loadPage } from './loadPage'
import { getUpgradeTarget } from '@/lib/entitlements'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => ({ user: null, planType: null, isPaid: false, isPro: false }) }))
afterEach(cleanup)

it('/pro vodi prijemne samo pod Pro', async () => {
  const Page = await loadPage('app/pro/page.js')
  render(<Page />)
  const marks = screen.getAllByText('Priprema za prijemne ispite').map(row => row.className)
  expect(marks).toEqual(['feat-check off', 'feat-check ok'])
})

it.each([
  ['Popis studija i izračun za jedan studij', '✓✓✓'],
  ['Izračun za sve studije', '✗✓✓'],
  ['Usporedba studija', '✗✓✓'],
  ['Popis gradiva', '✗✓✓'],
  ['Spremanje usporedbi', '✗✗✓'],
  ['AI uvid u usporedbu', '✗✗✓'],
])('/pretplata, prijemni: %s %s', async (feature, expected) => {
  const Page = await loadPage('app/pretplata/page.js')
  render(<Page />)
  const cells = screen.getByText(feature, { selector: 'td' }).parentElement.querySelectorAll('.cell-tier')
  expect([...cells].map(cell => cell.textContent).join('')).toBe(expected)
})

it('Standard nigdje ne obećava AI', async () => {
  const [, standard] = readFileSync('app/uspjeh/page.js', 'utf8').match(/starter: \{([\s\S]*?)\n  \},/)
  expect(standard).not.toMatch(/\bAI\b/)

  const Pretplata = await loadPage('app/pretplata/page.js')
  const { container } = render(<Pretplata />)
  const included = [...container.querySelectorAll('.pricing-tier-standard li:not(.f-no)')].map(li => li.textContent)
  expect(included.length).toBeGreaterThan(5)
  expect(included.join(' ')).not.toMatch(/\bAI\b/)
  for (const row of container.querySelectorAll('tbody tr')) {
    const [feature, , inStandard] = row.children
    if (inStandard && /\bAI\b/.test(feature.textContent)) expect(inStandard.textContent).toBe('✗')
  }
  cleanup()

  const Pro = await loadPage('app/pro/page.js')
  const card = render(<Pro />).container.querySelector('.price-card.std')
  expect([...card.querySelectorAll('.feat-check.ok')].map(row => row.textContent).join(' ')).not.toMatch(/\bAI\b/)
})

it('/pretplata pripremu za prijemne vodi samo pod Pro', async () => {
  const Page = await loadPage('app/pretplata/page.js')
  render(<Page />)
  const cells = screen.getByText('Priprema za fakultetske prijemne').parentElement.querySelectorAll('.cell-tier')
  expect([...cells].map(cell => cell.textContent).join('')).toBe('✗✗✓')
})

it('poziv na nadogradnju za prijemne vodi na Pro i sa Standarda', () => {
  for (const tier of ['free', 'starter']) expect(getUpgradeTarget('KALKULATOR_ENTRANCE_EXAM', { tier })).toBe('pro')
})
