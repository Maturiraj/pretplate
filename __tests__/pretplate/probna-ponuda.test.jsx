// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const offer = vi.hoisted(() => ({ live: false }))
vi.mock('@/lib/billing/trialOffer', () => ({ get TRIAL_OFFER_LIVE() { return offer.live } }))

import TrialBanner from '@/components/shared/TrialBanner'
import TrialPopup from '@/components/shared/TrialPopup'

afterEach(() => { cleanup(); offer.live = false })

it('ponuda je u kodu ugašena', async () => {
  const actual = await vi.importActual('@/lib/billing/trialOffer')
  expect(actual.TRIAL_OFFER_LIVE).toBe(false)
})

it('dok je ugašena, ne prikazuje se i ne hvata tipke', () => {
  const onDismiss = vi.fn()
  const { container } = render(<><TrialPopup onDismiss={onDismiss} /><TrialBanner onDismiss={onDismiss} /></>)
  expect(container.innerHTML).toBe('')
  fireEvent.keyDown(document.body, { key: 'Escape' })
  expect(onDismiss).not.toHaveBeenCalled()
})

describe('prozor kad je ponuda uključena', () => {
  const open = (props = {}) => { offer.live = true; return render(<TrialPopup onStart={vi.fn()} onDismiss={vi.fn()} {...props} />) }

  it('ima ulogu i naziv te preuzima fokus', () => {
    open()
    const dialog = screen.getByRole('dialog', { name: /Pro plana/ })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('Escape zatvara prozor', () => {
    const onDismiss = vi.fn()
    open({ onDismiss })
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('Tab ostaje u prozoru', () => {
    open()
    const buttons = screen.getAllByRole('button')
    buttons.at(-1).focus()
    fireEvent.keyDown(document.activeElement, { key: 'Tab' })
    expect(document.activeElement).toBe(buttons[0])
    fireEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(buttons.at(-1))
  })

  it('nakon zatvaranja vraća fokus', () => {
    const opener = document.body.appendChild(document.createElement('button'))
    opener.focus()
    open().unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })
})
