// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadPage } from './loadPage'
import { canAccess } from '@/lib/entitlements'

const mocks = vi.hoisted(() => ({ search: '' }))
vi.mock('@/lib/billing/checkoutPlans', async original => ({ ...(await original()), CHECKOUT_UI_LIVE: true }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => ({ user: null, planType: null, isPaid: false, isPro: false }) }))
afterEach(() => { cleanup(); mocks.search = '' })

const TIERS = ['free', 'starter', 'pro']
const allowed = (feature, extra = {}) =>
  TIERS.filter(tier => canAccess(feature, { user: { id: 'u1' }, available: true, ownsRecord: true, tier, ...extra }))

describe('prava prate ponudu', () => {
  it.each([
    ['DISCERE_EXAM', TIERS],
    ['DISCERE_EXAM_RESULT', TIERS],
    ['DISCERE_OFFICIAL_ANSWERS', TIERS],
    ['DISCERE_STATIC_EXPLANATIONS', ['starter', 'pro']],
    ['DISCERE_PRACTICE_FULL', ['starter', 'pro']],
    ['STUDY_PLAN_SAVE', ['starter', 'pro']],
    ['STUDY_STREAK', TIERS],
    ['DISCERE_TOPIC_STATS', ['starter', 'pro']],
    ['PROGRESS_BASIC', ['pro']],
    ['PROGRESS_ADVANCED', ['pro']],
    ['AI_PROFESOR', ['pro']],
    ['DISCERE_AI_PER_TASK', ['pro']],
  ])('%s', (feature, tiers) => expect(allowed(feature)).toEqual(tiers))

  it('službeni odgovori vrijede samo za vlastiti predani pokušaj', () => {
    expect(allowed('DISCERE_OFFICIAL_ANSWERS', { ownsRecord: false })).toEqual([])
  })
})

it('niz dana traži prijavu', () => {
  expect(canAccess('STUDY_STREAK', { user: null, tier: 'free' })).toBe(false)
})

it.each(['app/pro/page.js', 'app/pretplata/page.js'])('%s ne obećava trend, percentil ni analitiku kalkulatora', async file => {
  const Page = await loadPage(file)
  const { container } = render(<Page />)
  expect(container.textContent).not.toMatch(/trend|percentil|Kalkulator[^✓]{0,20}analitika/i)
})

it.each(['app/pro/page.js', 'app/pretplata/page.js'])('%s ograničenje AI-ja navodi jednom, bez prosjeka i iznosa', async file => {
  const Page = await loadPage(file)
  const { container } = render(<Page />)
  const text = container.textContent
  expect(text.match(/150/g)).toHaveLength(1)
  expect(text).toContain('Vrijedi i mjesečni limit za AI, obnavlja se 1. u mjesecu.')
  expect(text).not.toMatch(/5–10|nego dovoljn|Simulacije ispita|20 AI|dnevno/)
})

it('iz kalkulatora oba plana nude otključavanje, jer pragove otvara i Standard', async () => {
  mocks.search = 'from=kalkulator'
  const Page = await loadPage('app/pro/page.js')
  render(<Page />)
  expect(screen.getAllByRole('button', { name: /Otključaj kalkulator/ })).toHaveLength(2)
  expect(screen.queryByText(/Otključava kalkulator/)).toBeNull()
})

describe('/pretplata prikazuje istu podjelu', () => {
  it.each([
    ['Službeni odgovori nakon predaje', '✓✓✓'],
    ['Objašnjenja (svi predmeti)', '✗✓✓'],
    ['Statistika po temama', '✗✓✓'],
    ['Niz dana učenja (streak)', '✓✓✓'],
    ['Heatmap', '✗✗✓'],
    ['Kalkulator bodova i prag za jedan studij', '✓✓✓'],
    ['Bodovni pragovi svih studija', '✗✓✓'],
    ['Analiza napretka po predmetima', '✗✗✓'],
  ])('%s: %s', async (feature, expected) => {
    const Page = await loadPage('app/pretplata/page.js')
    render(<Page />)
    const cells = [...screen.getByText(feature, { selector: 'td' }).parentElement.querySelectorAll('.cell-tier')]
    expect(cells.map(cell => cell.textContent).join('')).toBe(expected)
  })
})
