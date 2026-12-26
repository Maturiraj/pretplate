/**
 * lib/billing/checkoutGuard.js
 * Sprječava drugu pretplatu istog korisnika. Samo za poslužitelj.
 * Svaka greška pri provjeri prekida checkout: bolje bez kupnje nego dvostruka naplata.
 */

// Pretplata u ovim stanjima postoji i može naplaćivati, čak i kad ne daje pristup.
const LIVE_STRIPE_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused'])

/** Ima li korisnik tekuću pretplatu prema našoj bazi. */
export async function hasLiveSubscription(userId, db) {
  const { data, error } = await db
    .from('subscriptions')
    .select('status')
    .eq('user_id', userId)
    .in('status', ['active', 'trialing', 'past_due'])
    .limit(1)
  if (error) throw new Error(`[billing] provjera pretplate: ${error.message}`)
  return data.length > 0
}

/**
 * Osigurava da je `session` jedini put do pretplate za kupca. Poziva se nakon
 * izrade sesije, a prije nego što korisnik dobije njezin URL.
 *
 * Od dvije istodobne sesije ona koja popis čita zadnja vidi obje i gasi drugu, pa
 * najviše jedna ostaje otvorena. Pretplata se provjerava tek poslije toga, da se
 * uhvati i kupnja dovršena u međuvremenu, prije dolaska webhooka.
 *
 * @returns {Promise<'ok'|'subscribed'|'busy'>}
 */
export async function claimCheckout(stripe, customerId, session) {
  let result = 'busy'
  try {
    const open = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 100 })
    for (const other of open.data) {
      if (other.id !== session.id) await stripe.checkout.sessions.expire(other.id)
    }

    const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })
    result = subs.data.some(({ status }) => LIVE_STRIPE_STATUSES.has(status)) ? 'subscribed' : 'ok'
  } catch (error) {
    // Sesiju je u međuvremenu ugasio drugi zahtjev ili je upravo plaćena.
    console.warn('[checkout] sesija nije preuzeta:', error.message)
  }

  if (result !== 'ok') await stripe.checkout.sessions.expire(session.id).catch(() => {})
  return result
}
