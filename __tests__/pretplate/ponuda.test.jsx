// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadPage } from './loadPage'
import { canAccess } from '@/lib/entitlements'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }), useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/hooks/useAuth', () => ({ useAuth: () => ({ user: null, planType: null, isPaid: false, isPro: false }) }))
afterEach(cleanup)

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
    ['PROGRESS_BASIC', ['pro']],
    ['PROGRESS_ADVANCED', ['pro']],
    ['AI_PROFESOR', ['pro']],
    ['DISCERE_AI_PER_TASK', ['pro']],
  ])('%s', (feature, tiers) => expect(allowed(feature)).toEqual(tiers))

  it('službeni odgovori vrijede samo za vlastiti predani pokušaj', () => {
    expect(allowed('DISCERE_OFFICIAL_ANSWERS', { ownsRecord: false })).toEqual([])
  })
})

describe('/pretplata prikazuje istu podjelu', () => {
  it.each([
    ['Službeni odgovori', '✓✓✓'],
    ['Objašnjenja (svi predmeti)', '✗✓✓'],
    ['Statistika rezultata', '✗✗✓'],
    ['Niz dana učenja (streak)', '✓✓✓'],
    ['Heatmap', '✗✗✓'],
    ['Analiza napretka po predmetima', '✗✗✓'],
  ])('%s: %s', async (feature, expected) => {
    const Page = await loadPage('app/pretplata/page.js')
    render(<Page />)
    const cells = [...screen.getByText(feature, { selector: 'td' }).parentElement.querySelectorAll('.cell-tier')]
    expect(cells.map(cell => cell.textContent).join('')).toBe(expected)
  })
})
