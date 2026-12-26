// POST /api/stripe/portal → { url } Stripe portala za prijavljenog korisnika.
// Tijelo je neobavezno: { returnTo } s popisa RETURN_PATHS, inače povratak na /pro.
// Poziva se s fetch POST; preglednik zatim otvara `url`. GET nije podržan.
//   401 UNAUTHENTICATED · 404 NO_SUBSCRIPTION · 500 PORTAL_UNAVAILABLE
import { NextResponse } from 'next/server'
import { getStripe } from '@/lib/stripe'
import { createClient } from '@/lib/supabase/server'

const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due'])

// Samo ove putanje. Adresa iz zahtjeva nikad ne ide izravno u Stripe.
const RETURN_PATHS = ['/pro', '/roditelji/postavke']

const reply = (body, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(request) {
  try {
    const body = await request?.json().catch(() => null)
    const returnPath = RETURN_PATHS.includes(body?.returnTo) ? body.returnTo : RETURN_PATHS[0]

    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return reply({ error: 'Nisi prijavljen.', code: 'UNAUTHENTICATED' }, 401)
    }

    // Kupac je zapisan uz pretplatu. RLS dopušta čitanje samo vlastitih redaka.
    const { data: subs, error: subError } = await supabase
      .from('subscriptions')
      .select('stripe_customer_id, status')
      .eq('user_id', user.id)
      .not('stripe_customer_id', 'is', null)
      .order('updated_at', { ascending: false })
    if (subError) throw new Error(subError.message)

    // Tekuća pretplata ima prednost pred novijim zapisom stare, otkazane.
    const sub = subs?.find(({ status }) => LIVE_STATUSES.has(status)) ?? subs?.[0]
    if (!sub) {
      return reply({ error: 'Na ovom računu nema pretplate.', code: 'NO_SUBSCRIPTION' }, 404)
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_URL || 'http://localhost:3000'
    const portalSession = await getStripe().billingPortal.sessions.create({
      customer:   sub.stripe_customer_id,
      return_url: `${appUrl}${returnPath}`,
    })

    return reply({ url: portalSession.url })
  } catch (error) {
    console.error('[portal]', error.message)
    return reply({ error: 'Portal pretplate trenutačno nije dostupan. Pokušaj ponovno.', code: 'PORTAL_UNAVAILABLE' }, 500)
  }
}
