import { NextResponse } from 'next/server'
import { getStripe } from '@/lib/stripe'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  syncCurrentSubscription,
  deactivateSubscription,
  userIdFromCustomer,
} from '@/lib/billing/subscriptions'
import { trackPaywallEventServer, PAYWALL_EVENTS } from '@/lib/analytics/paywallEvents'
import { FEATURE_FLAGS, isFeatureEnabled } from '@/lib/config/featureFlags'

const CLAIM_RPC = 'claim_stripe_webhook_event'
const COMPLETE_RPC = 'complete_stripe_webhook_event'
const FAIL_RPC = 'fail_stripe_webhook_event'

class WebhookContractError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WebhookContractError'
    this.code = code
  }
}

function featureDisabled() {
  return NextResponse.json(
    { error: 'Naplata je privremeno nedostupna.', code: 'FEATURE_DISABLED' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } }
  )
}

function retryableError(code = 'WEBHOOK_PROCESSING_FAILED') {
  return NextResponse.json(
    { error: 'Webhook obrada privremeno nije uspjela.', code },
    {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' },
    }
  )
}

function errorCodeFor(error) {
  if (error instanceof WebhookContractError) return error.code

  const message = error instanceof Error ? error.message : String(error)
  if (/unrecognised stripe price/i.test(message)) {
    return 'BILLING_MAPPING_REJECTED'
  }
  if (/cannot resolve user/i.test(message)) return 'USER_RESOLUTION_FAILED'
  return 'WEBHOOK_PROCESSING_FAILED'
}

function claimResult(data) {
  return Array.isArray(data) ? data[0] : data
}

async function claimEvent(supabase, event) {
  const { data, error } = await supabase.rpc(CLAIM_RPC, {
    p_event_id: event.id,
    p_event_type: event.type,
  })

  if (error) {
    throw new WebhookContractError('WEBHOOK_CLAIM_FAILED', 'Webhook claim RPC failed')
  }

  const claim = claimResult(data)
  if (!claim?.status) {
    throw new WebhookContractError('WEBHOOK_CLAIM_FAILED', 'Webhook claim RPC returned no status')
  }
  return claim
}

async function completeEvent(supabase, eventId, claimToken) {
  const { data, error } = await supabase.rpc(COMPLETE_RPC, {
    p_event_id: eventId,
    p_claim_token: claimToken,
  })

  if (error || data !== true) {
    throw new WebhookContractError('WEBHOOK_COMPLETE_FAILED', 'Webhook completion RPC failed')
  }
}

async function failEvent(supabase, eventId, claimToken, errorCode) {
  const { data, error } = await supabase.rpc(FAIL_RPC, {
    p_event_id: eventId,
    p_claim_token: claimToken,
    p_error_code: errorCode,
  })
  return !error && data === true
}

// Samo vlasnik mora biti isti. Plan određuje cijena, ne metadata.
function assertUserAgreement(session, subscription) {
  const sessionUserId = session.metadata?.user_id
  const subscriptionUserId = subscription.metadata?.user_id
  if (sessionUserId && subscriptionUserId && sessionUserId !== subscriptionUserId) {
    throw new WebhookContractError(
      'STRIPE_USER_METADATA_MISMATCH',
      'Checkout and subscription user metadata disagree'
    )
  }
}

// Priority: subscription metadata, DB customer mapping, Stripe customer metadata.
async function resolveUserId(subscription, supabase, stripe) {
  if (subscription.metadata?.user_id) return subscription.metadata.user_id

  const customerId = typeof subscription.customer === 'string'
    ? subscription.customer
    : subscription.customer?.id

  if (!customerId) return null

  const userId = await userIdFromCustomer(customerId, supabase)
  if (userId) return userId

  try {
    const customer = await stripe.customers.retrieve(customerId)
    if (!customer.deleted && customer.metadata?.user_id) return customer.metadata.user_id
  } catch {
    // Resolution failure is handled by the caller without exposing provider data.
  }

  return null
}

/**
 * Je li vlasnik pretplate stvarno obrisan. Brisanjem računa nestaje i redak
 * pretplate, pa postojeći redak znači da pripada nekom drugom. Kad se bilo što od
 * toga ne može potvrditi, odgovor je ne: tuđa pretplata ne smije se otkazati.
 */
async function isOwnerDeleted(userId, subscriptionId, supabase) {
  try {
    const { data: rows, error: readError } = await supabase
      .from('subscriptions')
      .select('user_id')
      .eq('stripe_subscription_id', subscriptionId)
    if (readError || !Array.isArray(rows) || rows.length > 0) return false

    const { error } = await supabase.auth.admin.getUserById(userId)
    return error?.code === 'user_not_found'
  } catch {
    return false
  }
}

const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired'])

/**
 * Upisuje stanje pretplate. Brisanjem računa nestaju profil i pretplata u bazi, ali
 * Stripe i dalje naplaćuje, pa se pretplata obrisanog korisnika ondje otkazuje.
 * @returns {Promise<{ plan: string, status: string }|null>} null = korisnik je obrisan
 */
async function syncOrCancel(userId, subscription, supabase, stripe) {
  let result = null
  let failure = null
  try {
    result = await syncCurrentSubscription(userId, subscription, { stripe, db: supabase })
    if (!result.unknown) return result
  } catch (error) {
    failure = error
  }

  if (!(await isOwnerDeleted(userId, subscription.id, supabase))) {
    if (failure) throw failure
    return result
  }

  const { status } = await stripe.subscriptions.retrieve(subscription.id)
  if (!ENDED_STATUSES.has(status)) {
    await stripe.subscriptions.cancel(subscription.id)
    console.warn('[webhook] otkazana pretplata obrisanog korisnika', { subscriptionId: subscription.id })
  }
  return null
}

async function handleCheckoutCompleted(session, supabase, stripe) {
  if (session.mode !== 'subscription') return

  const subscriptionId = typeof session.subscription === 'string'
    ? session.subscription
    : session.subscription?.id

  if (!subscriptionId) {
    throw new WebhookContractError(
      'STRIPE_SUBSCRIPTION_ID_MISSING',
      'Checkout session has no subscription ID'
    )
  }

  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['items.data.price'],
  })

  assertUserAgreement(session, subscription)

  const metadataPatch = {}
  if (!subscription.metadata?.user_id && session.metadata?.user_id) {
    metadataPatch.user_id = session.metadata.user_id
  }
  if (!subscription.metadata?.plan && session.metadata?.plan) {
    metadataPatch.plan = session.metadata.plan
  }
  if (Object.keys(metadataPatch).length > 0) {
    subscription.metadata = { ...subscription.metadata, ...metadataPatch }
  }

  const userId = await resolveUserId(subscription, supabase, stripe)
  if (!userId) {
    throw new WebhookContractError(
      'USER_RESOLUTION_FAILED',
      `Cannot resolve user for subscription ${subscriptionId}`
    )
  }

  // derivePlanFromStripe runs before the helper's first DB write, so unknown
  // prices fail closed.
  const result = await syncOrCancel(userId, subscription, supabase, stripe)
  if (!result) return

  if (Object.keys(metadataPatch).length > 0) {
    await stripe.subscriptions.update(subscriptionId, {
      metadata: { ...subscription.metadata },
    })
  }

  trackPaywallEventServer(userId, PAYWALL_EVENTS.CHECKOUT_COMPLETED, {
    tier: result.plan,
    source: 'stripe_checkout',
  }).catch(() => {})
}

// Događaji mogu stići kasno i izvan redoslijeda, pa njihov sadržaj nije mjerodavan:
// zakašnjeli "updated" vratio bi plan nakon otkaza. Upisuje se trenutno stanje.
async function handleSubscriptionUpsert(subscriptionId, supabase, stripe) {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['items.data.price'],
  })
  if (subscription.status === 'canceled') {
    await deactivateSubscription(subscriptionId, supabase)
    return
  }

  const userId = await resolveUserId(subscription, supabase, stripe)
  if (!userId) {
    throw new WebhookContractError(
      'USER_RESOLUTION_FAILED',
      `Cannot resolve user for subscription ${subscription.id}`
    )
  }
  await syncOrCancel(userId, subscription, supabase, stripe)
}

async function processEvent(event, supabase, stripe) {
  switch (event.type) {
    case 'checkout.session.completed':
      await handleCheckoutCompleted(event.data.object, supabase, stripe)
      break

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      await handleSubscriptionUpsert(event.data.object.id, supabase, stripe)
      break

    case 'customer.subscription.deleted':
      await deactivateSubscription(event.data.object.id, supabase)
      break

    case 'invoice.payment_failed': {
      const customerId = typeof event.data.object.customer === 'string'
        ? event.data.object.customer
        : event.data.object.customer?.id
      const userId = customerId ? await userIdFromCustomer(customerId, supabase) : null
      console.warn('[webhook] invoice.payment_failed', {
        customerId,
        userId,
        invoiceId: event.data.object.id,
      })
      break
    }

    default:
      break
  }
}

export async function POST(req) {
  // This must precede body reads, Stripe provider access and admin client work.
  if (!isFeatureEnabled(FEATURE_FLAGS.BILLING_V2)) return featureDisabled()

  const signature = req.headers.get('stripe-signature')
  if (!signature) {
    return NextResponse.json(
      { error: 'Nedostaje stripe-signature header.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
  if (!webhookSecret) return retryableError('WEBHOOK_NOT_CONFIGURED')

  let body
  try {
    body = await req.text()
  } catch {
    return retryableError('WEBHOOK_BODY_READ_FAILED')
  }

  let stripe
  try {
    stripe = getStripe()
  } catch {
    return retryableError('BILLING_PROVIDER_NOT_CONFIGURED')
  }

  let event
  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret)
  } catch {
    return NextResponse.json(
      { error: 'Invalid webhook signature.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  if (!event?.id || !event?.type || !event?.data?.object) {
    return NextResponse.json(
      { error: 'Invalid Stripe event.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  let supabase
  try {
    supabase = createAdminClient()
  } catch {
    return retryableError('BILLING_STORAGE_NOT_CONFIGURED')
  }
  let claim
  try {
    claim = await claimEvent(supabase, event)
  } catch (error) {
    console.error('[webhook] claim failed', { eventId: event.id, eventType: event.type })
    return retryableError(errorCodeFor(error))
  }

  if (claim.status === 'processed') {
    return NextResponse.json({ received: true, duplicate: true })
  }
  if (claim.status === 'in_progress') {
    return retryableError('WEBHOOK_EVENT_IN_PROGRESS')
  }
  if (claim.status !== 'claimed' || !claim.claim_token) {
    return retryableError('WEBHOOK_CLAIM_INVALID')
  }

  try {
    await processEvent(event, supabase, stripe)
    await completeEvent(supabase, event.id, claim.claim_token)
    return NextResponse.json({ received: true })
  } catch (error) {
    const errorCode = errorCodeFor(error)
    const failed = await failEvent(
      supabase,
      event.id,
      claim.claim_token,
      errorCode
    ).catch(() => false)

    console.error('[webhook] processing failed', {
      eventId: event.id,
      eventType: event.type,
      errorCode,
      failureRecorded: failed,
    })
    return retryableError(errorCode)
  }
}
