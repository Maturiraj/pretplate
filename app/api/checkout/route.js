import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { buildPriceMap, getOrCreateStripeCustomer } from '@/lib/billing/subscriptions'
import { claimCheckout, hasLiveSubscription } from '@/lib/billing/checkoutGuard'
import { getStripe } from '@/lib/stripe'
import { trackPaywallEventServer } from '@/lib/analytics/paywallEvents'
import { PAYWALL_EVENTS } from '@/lib/analytics/paywallEvents'
import { isBillingCheckoutEnabled } from '@/lib/config/featureFlags'
import { isValidFromKey } from '@/lib/billing/fromMap'
import { PRICES } from '@/lib/billing/plans'

const PLANOVI = {
  starter: process.env.NEXT_PUBLIC_STRIPE_STARTER_MONTHLY_PRICE_ID,
  starter_god: process.env.NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID,
  pro:     process.env.NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID,
  pro_god: process.env.NEXT_PUBLIC_STRIPE_PRO_YEARLY_PRICE_ID,
}

/** Isti Stripe ID na dva plana naplatio bi krivi iznos ili zaustavio aktivaciju. */
function assertDistinctPrices() {
  buildPriceMap() // baca grešku ako isti ID vodi u dva plana
  const ids = Object.values(PLANOVI).filter(Boolean)
  if (new Set(ids).size !== ids.length) throw new Error('Isti Stripe price ID postavljen je za više planova.')
}

function alreadySubscribed() {
  return NextResponse.json(
    { error: 'Već imaš pretplatu. Upravljaj njome kroz portal. Ako je tek plaćena, pričekaj minutu.', code: 'ALREADY_SUBSCRIBED' },
    { status: 409 }
  )
}

export async function POST(request) {
  if (!isBillingCheckoutEnabled()) {
    return NextResponse.json(
      { error: 'Naplata je privremeno nedostupna.', code: 'FEATURE_DISABLED' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  try {
    const { plan, from } = await request.json()

    // ── Validate plan ───────────────────────────────────────────────────────
    const priceId = PLANOVI[plan]
    if (!priceId) {
      return NextResponse.json({ error: 'Nepoznati plan' }, { status: 400 })
    }
    assertDistinctPrices()

    // ── Auth ────────────────────────────────────────────────────────────────
    const cookieStore = await cookies()
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      {
        cookies: {
          getAll() { return cookieStore.getAll() },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          },
        },
      }
    )

    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: 'Nisi prijavljen' }, { status: 401 })
    }

    // ── Spriječi dvostruku pretplatu ─────────────────────────────────────────
    // Tekuća pretplata, i ona s neuspjelom naplatom, vodi na portal. Stripe se
    // provjerava ponovno nakon izrade sesije (claimCheckout).
    if (await hasLiveSubscription(user.id, supabase)) return alreadySubscribed()

    // ── Reuse Stripe customer — prevents duplicate customers ─────────────────
    // getOrCreateStripeCustomer looks up the subscriptions table first so
    // returning customers reuse the same customer object on Stripe.
    const customerId = await getOrCreateStripeCustomer({
      userId: user.id,
      email:  user.email,
    })

    const stripe = getStripe()

    // Sanitiziraj "from" (whitelist) prije ugrađivanja u Stripe URL-ove — tako se
    // odredište prenosi kroz checkout i /pro obećanje "vraćamo te natrag" postaje istinito.
    const safeFrom = isValidFromKey(from) ? from : ''
    const fromQS = safeFrom ? `&from=${safeFrom}` : ''

    // ── Create checkout session ──────────────────────────────────────────────
    // user_id in both metadata AND subscription_data.metadata so
    // it's available on both checkout.session.completed and
    // customer.subscription.* events.
    const session = await stripe.checkout.sessions.create({
      mode:                 'subscription',
      payment_method_types: ['card'],
      customer:             customerId,
      line_items:           [{ price: priceId, quantity: 1 }],
      metadata:             { user_id: user.id, plan },
      subscription_data: {
        metadata: { user_id: user.id, plan },
      },
      success_url: `${process.env.NEXT_PUBLIC_URL}/uspjeh?session_id={CHECKOUT_SESSION_ID}${fromQS}`,
      // Odustajanje vodi na /pro s canceled bannerom (koji je prije bio mrtav kod jer je
      // cancel išao na /#cijene) uz očuvani "from" za povratni gumb.
      cancel_url:  `${process.env.NEXT_PUBLIC_URL}/pro?canceled=1${fromQS}${PRICES[plan].interval === 'year' ? '&billing=yearly' : ''}`,
      // Allow promo codes
      allow_promotion_codes: true,
    })

    const claim = await claimCheckout(stripe, customerId, session)
    if (claim === 'subscribed') return alreadySubscribed()
    if (claim === 'busy') {
      return NextResponse.json(
        { error: 'Kupnja je već otvorena u drugoj kartici. Pokušaj ponovno.', code: 'CHECKOUT_IN_PROGRESS' },
        { status: 409 }
      )
    }

    // Track
    trackPaywallEventServer(user.id, PAYWALL_EVENTS.CHECKOUT_STARTED, {
      tier:   plan,
      source: from ?? 'unknown',
    }).catch(() => {})

    return NextResponse.json({ url: session.url })

  } catch (error) {
    console.error('[checkout] Stripe greška:', error)
    return NextResponse.json({ error: 'Naplata trenutačno nije uspjela.' }, { status: 500 })
  }
}
