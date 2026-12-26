import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import TrialBanner from '@/components/shared/TrialBanner'
import TrialPopup from '@/components/shared/TrialPopup'

it('probna ponuda se nigdje ne prikazuje', () => {
  expect(renderToStaticMarkup(<><TrialPopup /><TrialBanner /></>)).toBe('')
})
