// lib/ab/paywallVariant.js
// ─────────────────────────────────────────────────────────────────────────────
// A/B test: ROI-framed paywall copy vs generic "Pro feature".
//
// Variant assignment is sticky per browser (localStorage key "pw_ab").
// Force a variant by setting ?pw_ab=control or ?pw_ab=roi in the URL.
// Track conversions by checking which variant was shown before /pro click.
//
// Variants:
//   control  — current "Pro feature" + "Nadogradi →"
//   roi      — direct value prop: price anchor + concrete save framing
// ─────────────────────────────────────────────────────────────────────────────

import { PLANS } from '@/lib/billing/plans'

const STORAGE_KEY = 'pw_ab'

/**
 * Returns 'control' or 'roi'.
 * Safe to call client-side only (returns 'control' on server / SSR).
 */
export function getPaywallVariant() {
  if (typeof window === 'undefined') return 'control'

  // URL override (for manual QA or forced analytics segments)
  const urlParam = new URLSearchParams(window.location.search).get('pw_ab')
  if (urlParam === 'control' || urlParam === 'roi') {
    try { localStorage.setItem(STORAGE_KEY, urlParam) } catch {}
    return urlParam
  }

  // Sticky assignment
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'control' || stored === 'roi') return stored
  } catch {}

  // 50/50 random assignment
  const variant = Math.random() < 0.5 ? 'control' : 'roi'
  try { localStorage.setItem(STORAGE_KEY, variant) } catch {}
  return variant
}

// Izvori za brojke o MEF-u Zagreb (provjereno 26. 12. 2026.; obnoviti svake sezone):
//   300 mjesta, a prijavljenih 2026. 853 (studiraj.com/blog/upis-medicina-zagreb)
//   odnosno 1090 (trinom.hr, pripreme za Medicinski fakultet), dakle više od 2 po mjestu.
//   Pripreme samo za prijemni, 90 sati: 482 €, s popustom 459 € (trinom.hr).
const MEF_PREP_PRICE = 'oko 480 €'

// ── Copy per feature × variant ────────────────────────────────────────────────

export const PAYWALL_COPY = {
  // PuttingRateCard — spremnost za prijemni. Napredak se zasad bilježi samo iz dijela
  // skripti, pa se kartica ne ističe kao razlog za Pro: obje inačice su iste i neutralne.
  puttingRate: {
    control: {
      badge:   'Pro',
      title:   'Spremnost za prijemni',
      desc:    'Na temelju zabilježenog napretka u učenju.',
      cta:     'Pogledaj planove →',
    },
    roi: {
      badge:   'Pro',
      title:   'Spremnost za prijemni',
      desc:    'Na temelju zabilježenog napretka u učenju.',
      cta:     'Pogledaj planove →',
    },
  },

  // AIBriefingCard — tjedni AI briefing
  aiBriefing: {
    control: {
      badge:   'Pro feature',
      title:   'AI tjedni briefing',
      desc:    'Svaki ponedjeljak Claude analizira tvoj progress i generira personalizirani plan za tjedan.',
      cta:     'Nadogradi →',
    },
    roi: {
      badge:   PLANS.pro.priceLabel,
      title:   'Tvoj osobni MEF trener, svaki tjedan',
      desc:    `Pripreme za prijemni na MEF-u (90 sati) stoje ${MEF_PREP_PRICE}. Ovdje dobivaš tjedni savjet na temelju svog stvarnog napretka.`,
      cta:     `Aktiviraj za ${PLANS.pro.priceLabel} →`,
    },
  },

  // WeaknessHeatmap — locked topics
  weaknessLock: {
    control: {
      text: (n) => `🔒 Još ${n} slabih tema otključano je uz Pro.`,
      cta:  'Nadogradi →',
    },
    roi: {
      text: (n) => `🔒 ${n} skrivenih slabosti — pronađi ih prije prijemnog.`,
      cta:  'Otključaj sve teme →',
    },
  },

  // SimulatorLauncher — free limit notice
  simulatorFree: {
    control: {
      label: 'Free plan:',
      desc:  '1 simulator tjedno. Standard i Pro imaju unlimited.',
      cta:   'Nadogradi',
    },
    roi: {
      label: 'MEF Zagreb: 300 mjesta i više od dvoje kandidata po mjestu.',
      desc:  `Pro je ${PLANS.pro.priceLabel}, a pripreme od 90 sati ${MEF_PREP_PRICE}.`,
      cta:   'Otključaj neograničene →',
    },
  },
}
