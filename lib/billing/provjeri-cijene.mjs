// Uspoređuje lib/billing/plans.js sa Stripeom u testnom načinu. Samo čita.
//   STRIPE_SECRET_KEY=<testni ključ> NEXT_PUBLIC_STRIPE_..._PRICE_ID=... node lib/billing/provjeri-cijene.mjs
// Bez testnog ključa ne šalje nijedan zahtjev.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRICES } from './plans.js'

export function isTestKey(key) {
  return typeof key === 'string' && /^(sk|rk)_test_/.test(key)
}

/** Popis razlika između očekivane cijene i Stripe Price objekta. */
export function comparePrice(expected, price) {
  const checks = [
    ['iznos', expected.amountCents, price.unit_amount],
    ['valuta', expected.currency, price.currency],
    ['razdoblje', expected.interval, price.recurring?.interval],
    ['broj razdoblja', 1, price.recurring?.interval_count],
    ['aktivna', true, price.active],
    ['testni način', false, price.livemode],
  ]
  return checks
    .filter(([, want, got]) => want !== got)
    .map(([name, want, got]) => `${name}: očekivano ${want}, u Stripeu ${got}`)
}

export async function checkPrices({ env = process.env, fetchImpl = fetch } = {}) {
  if (!isTestKey(env.STRIPE_SECRET_KEY)) {
    throw new Error('Treba testni STRIPE_SECRET_KEY (sk_test_ ili rk_test_). Ništa nije provjereno.')
  }
  const results = []
  for (const [plan, expected] of Object.entries(PRICES)) {
    const priceId = env[expected.priceEnv]
    if (!priceId) {
      results.push({ plan, problems: [`nedostaje ${expected.priceEnv}`] })
      continue
    }
    const response = await fetchImpl(`https://api.stripe.com/v1/prices/${encodeURIComponent(priceId)}`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
      signal: AbortSignal.timeout(15000),
    })
    results.push({
      plan,
      problems: response.ok
        ? comparePrice(expected, await response.json())
        : [`Stripe je vratio ${response.status}`],
    })
  }
  return results
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const results = await checkPrices()
    for (const { plan, problems } of results) {
      console.log(problems.length ? `PAD ${plan}: ${problems.join('; ')}` : `U redu ${plan}`)
    }
    if (results.some(({ problems }) => problems.length)) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
