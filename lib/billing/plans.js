// lib/billing/plans.js
// Jedini izvor cijena. Koriste ga /pro, /pretplata, paywall komponente, naslovnica
// i simulator (kroz DISCERE_CONFIG). Bez server-only uvoza, pa radi i u pregledniku.
//
// Iznos koji se stvarno naplaćuje određuje Stripe. Podudarnost provjerava
// `node lib/billing/provjeri-cijene.mjs` (samo testni ključ).
//
// MatEngineCore čita planName/price (Pro-only AI značajke) i standardPlanName/
// standardPrice (vježbanje i razrada rezultata) iz DISCERE_CONFIG-a; hardkodirane
// vrijednosti u engineu su samo fallback dok poruka ne stigne.

/** Cijene po checkout ključu (isti ključevi kao CHECKOUT_PLANS). Iznosi su u centima. */
export const PRICES = Object.freeze({
  starter: Object.freeze({
    tier: 'starter', interval: 'month', amountCents: 499, currency: 'eur',
    priceEnv: 'NEXT_PUBLIC_STRIPE_STARTER_MONTHLY_PRICE_ID',
  }),
  starter_god: Object.freeze({
    tier: 'starter', interval: 'year', amountCents: 4500, currency: 'eur',
    priceEnv: 'NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID',
  }),
  pro: Object.freeze({
    tier: 'pro', interval: 'month', amountCents: 999, currency: 'eur',
    priceEnv: 'NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID',
  }),
  pro_god: Object.freeze({
    tier: 'pro', interval: 'year', amountCents: 9000, currency: 'eur',
    priceEnv: 'NEXT_PUBLIC_STRIPE_PRO_YEARLY_PRICE_ID',
  }),
})

/** 499 → '4,99', 9000 → '90' */
export function formatAmount(cents) {
  if (cents % 100 === 0) return String(cents / 100)
  return (cents / 100).toFixed(2).replace('.', ',')
}

/**
 * Cijena plana za prikaz.
 * @param {'starter'|'pro'} tier
 * @param {'monthly'|'yearly'} [billing]
 * @returns {{ checkoutPlan: string, perMonth: string, perMonthLabel: string,
 *   total: string|null, totalLabel: string|null, savingsPercent: number }|null}
 *   `total` je iznos jedne godišnje naplate, null za mjesečnu.
 *   `savingsPercent` je 0 kad godišnja naplata ne štedi ni jedan posto.
 *   null = taj se plan u tom razdoblju ne prodaje.
 */
export function getPrice(tier, billing = 'monthly') {
  const find = interval => Object.entries(PRICES)
    .find(([, price]) => price.tier === tier && price.interval === interval)
  const yearly = billing === 'yearly'
  const match = find(yearly ? 'year' : 'month')
  if (!match) return null

  const [checkoutPlan, { amountCents }] = match
  const perMonth = formatAmount(yearly ? amountCents / 12 : amountCents)
  const monthlyCents = find('month')?.[1].amountCents
  return {
    checkoutPlan,
    perMonth,
    perMonthLabel: `${perMonth} €/mj`,
    total: yearly ? formatAmount(amountCents) : null,
    totalLabel: yearly ? `${formatAmount(amountCents)} € godišnje` : null,
    savingsPercent: yearly && monthlyCents
      ? Math.max(0, Math.round((1 - amountCents / (monthlyCents * 12)) * 100))
      : 0,
  }
}

function monthlyPlan(tier, name) {
  const { checkoutPlan, perMonthLabel } = getPrice(tier)
  return { tier, name, priceEur: PRICES[checkoutPlan].amountCents / 100, priceLabel: perMonthLabel, checkoutPlan }
}

/** Opis godišnje naplate, npr. "45 € odjednom, obnavlja se svake godine · ušteda 25%". */
export function yearlyTerms(tier) {
  const price = getPrice(tier, 'yearly')
  if (!price) return null
  const savings = price.savingsPercent > 0 ? ` · ušteda ${price.savingsPercent}%` : ''
  return `${price.total} € odjednom, obnavlja se svake godine${savings}`
}

/** Najveća ušteda godišnje naplate među planovima, u postocima. */
const yearlySavings = ['starter', 'pro'].map(tier => getPrice(tier, 'yearly')?.savingsPercent ?? 0)
export const MAX_YEARLY_SAVINGS = Math.max(...yearlySavings)

/** Oznaka uz „Godišnje”: '−25%' kad oba plana štede jednako, inače 'do −25%'. */
export const YEARLY_BADGE = MAX_YEARLY_SAVINGS > 0
  ? `${yearlySavings.every(savings => savings === MAX_YEARLY_SAVINGS) ? '' : 'do '}−${MAX_YEARLY_SAVINGS}%`
  : null

export const PLANS = {
  starter: monthlyPlan('starter', 'Standard'),
  pro:     monthlyPlan('pro', 'Pro'),
}

export const UPGRADE_PLAN = PLANS.pro

/** Naziv + cijena plana koji simulator nudi kod paywalla. */
export function upgradeOffer() {
  return { planName: UPGRADE_PLAN.name, price: UPGRADE_PLAN.priceLabel }
}
