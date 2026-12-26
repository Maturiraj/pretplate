/**
 * lib/billing/subscriptions.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Server-side subscription helpers.
 * All functions use the Supabase admin client (service role, bypasses RLS).
 * NEVER import this module in client components or API routes that run in the
 * browser — it contains server-only imports.
 *
 * Tier rank:  free(0) < starter(1) < pro(2)
 *
 * Usage:
 *   import { getUserEntitlements, canAccessAIResults } from '@/lib/billing/subscriptions'
 *   const ent = await getUserEntitlements(userId)
 *   if (!ent.canAccessAIResults) return accessDenied()
 */

import { createHash } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { getStripe }         from '@/lib/stripe'
import { getEffectiveTier, tierRank } from '@/lib/billing/getEffectiveTier'
import { FEATURES, hasCapabilityTier } from '@/lib/entitlements'
import { isParentLinkingV2Enabled } from '@/lib/config/featureFlags'
import { mergeFamilyTier } from '@/lib/family/familyTier'
import { TierUnavailableError } from '@/lib/billing/tierUnavailable'

// ─── Constants ───────────────────────────────────────────────────────────────

export { FREE_PREVIEW_LIMIT } from '@/lib/entitlements'

// TIER_RANK i pravilo isteka žive u getEffectiveTier.js (jedan izvor istine);
// ovdje se samo re-exportaju zbog postojećih importa.
export { TIER_RANK } from '@/lib/billing/getEffectiveTier'

/** Map Stripe price IDs → plan tier. Loaded lazily so env is available. */
export function buildPriceMap() {
  const priceMap = new Map()

  const register = (priceId, tier, source) => {
    if (!priceId) return

    const existingTier = priceMap.get(priceId)
    if (existingTier && existingTier !== tier) {
      throw new Error(`[billing] Stripe price ${priceId} has conflicting tier mappings (${existingTier}/${tier}) via ${source}`)
    }

    priceMap.set(priceId, tier)
  }

  // Canonical checkout env names.
  register(process.env.NEXT_PUBLIC_STRIPE_STARTER_MONTHLY_PRICE_ID, 'starter', 'NEXT_PUBLIC_STRIPE_STARTER_MONTHLY_PRICE_ID')
  register(process.env.NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID, 'starter', 'NEXT_PUBLIC_STRIPE_STARTER_YEARLY_PRICE_ID')
  register(process.env.NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID, 'pro', 'NEXT_PUBLIC_STRIPE_PRO_MONTHLY_PRICE_ID')
  register(process.env.NEXT_PUBLIC_STRIPE_PRO_YEARLY_PRICE_ID, 'pro', 'NEXT_PUBLIC_STRIPE_PRO_YEARLY_PRICE_ID')

  // Backwards-compatible server aliases. Conflicting tiers fail closed.
  register(process.env.STRIPE_PRICE_STARTER, 'starter', 'STRIPE_PRICE_STARTER')
  register(process.env.STRIPE_PRICE_PRO, 'pro', 'STRIPE_PRICE_PRO')
  register(process.env.STRIPE_PRICE_PRO_GOD, 'pro', 'STRIPE_PRICE_PRO_GOD')

  return priceMap
}

// ─── Stripe status → app status ───────────────────────────────────────────────

function mapStripeStatus(status) {
  switch (status) {
    case 'active':    return 'active'
    case 'trialing':  return 'trialing'
    case 'past_due':  return 'past_due'
    case 'incomplete': return 'incomplete'
    default:          return 'inactive'
  }
}

// ─── Derive plan from Stripe subscription object ─────────────────────────────

/**
 * @param {import('stripe').Stripe.Subscription} stripeSub
 * @returns {'starter'|'pro'}
 */
export function derivePlanFromStripe(stripeSub) {
  // Mjerodavna je samo cijena, i to s popisa. metadata.plan opisuje plan u trenutku
  // kupnje i ostaje star kad korisnik promijeni plan u portalu, pa ne odlučuje.
  const priceId = stripeSub.items?.data?.[0]?.price?.id
  const priceMap = buildPriceMap()

  if (!priceId || !priceMap.has(priceId)) {
    throw new Error(`[billing] Unrecognised Stripe price (price=${priceId ?? 'none'})`)
  }

  return priceMap.get(priceId)
}

// ─── Efektivna pretplata ─────────────────────────────────────────────────────

const ACTIVE_STATUSES = ['active', 'trialing']

const periodEndMs = sub => sub.current_period_end == null
  ? Infinity
  : new Date(sub.current_period_end).getTime() || 0

/** Najbolja od aktivnih pretplata: viši važeći plan, zatim kasniji istek. */
export function pickBestSubscription(subs) {
  return [...(subs ?? [])].sort((a, b) =>
    (tierRank(getEffectiveTier(b)) - tierRank(getEffectiveTier(a)))
    || (periodEndMs(b) === periodEndMs(a) ? 0 : periodEndMs(b) - periodEndMs(a))
  )[0] ?? null
}

/** Upisuje profiles.plan_type iz svih preostalih aktivnih pretplata korisnika. */
async function syncProfilePlan(userId, db) {
  const { data, error } = await db
    .from('subscriptions')
    .select('plan, status, current_period_end')
    .eq('user_id', userId)
    .in('status', ACTIVE_STATUSES)
  if (error) throw new Error(`[billing] active subscriptions: ${error.message}`)

  const best = pickBestSubscription(data)
  const { error: profErr } = await db
    .from('profiles')
    .update({ plan_type: best?.plan ?? null, pro_expires_at: best?.current_period_end ?? null })
    .eq('id', userId)
  if (profErr) throw new Error(`[billing] profiles update: ${profErr.message}`)
}

// ─── Supabase sync helpers ────────────────────────────────────────────────────

/**
 * Upsert subscriptions row, then derive profiles.plan_type from all active rows.
 * This is the authoritative write path for all subscription changes.
 *
 * @param {string} userId
 * @param {import('stripe').Stripe.Subscription} stripeSub
 * @param {ReturnType<typeof createAdminClient>} [supabase]
 */
export async function syncSubscriptionToSupabase(userId, stripeSub, supabase) {
  const customerId = typeof stripeSub.customer === 'string'
    ? stripeSub.customer
    : stripeSub.customer?.id

  const appStatus = mapStripeStatus(stripeSub.status)
  const plan      = derivePlanFromStripe(stripeSub)
  const db        = supabase ?? createAdminClient()

  const periodEndUnix = stripeSub.items?.data?.[0]?.current_period_end
    ?? stripeSub.current_period_end
    ?? null
  const periodEnd = periodEndUnix
    ? new Date(periodEndUnix * 1000).toISOString()
    : null

  // 1. Upsert subscriptions row
  const { error: subErr } = await db
    .from('subscriptions')
    .upsert({
      user_id:                userId,
      plan,
      status:                 appStatus,
      stripe_customer_id:     customerId,
      stripe_subscription_id: stripeSub.id,
      current_period_end:     periodEnd,
      updated_at:             new Date().toISOString(),
    }, { onConflict: 'stripe_subscription_id' })

  if (subErr) throw new Error(`[billing] subscriptions upsert: ${subErr.message}`)

  // 2. Sync profiles.plan_type — this is what useAuth reads in the browser
  await syncProfilePlan(userId, db)

  return { plan, status: appStatus, periodEnd }
}

/**
 * Mark subscription inactive, then derive profiles.plan_type from what remains.
 *
 * @param {string} stripeSubscriptionId
 * @param {ReturnType<typeof createAdminClient>} [supabase]
 */
export async function deactivateSubscription(stripeSubscriptionId, supabase) {
  const db = supabase ?? createAdminClient()

  // Find the user first so we can update their profile
  const { data: sub, error: readErr } = await db
    .from('subscriptions')
    .select('user_id')
    .eq('stripe_subscription_id', stripeSubscriptionId)
    .maybeSingle()

  // Bez provjere bi redak postao neaktivan, a profil bi zadržao plan.
  if (readErr) throw new Error(`[billing] deactivateSubscription read: ${readErr.message}`)

  const { error: subErr } = await db
    .from('subscriptions')
    .update({ status: 'inactive', current_period_end: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('stripe_subscription_id', stripeSubscriptionId)

  if (subErr) throw new Error(`[billing] deactivateSubscription: ${subErr.message}`)

  if (sub?.user_id) await syncProfilePlan(sub.user_id, db)
}

const subscriptionState = sub => JSON.stringify([
  sub.status,
  sub.items?.data?.[0]?.price?.id,
  sub.items?.data?.[0]?.current_period_end ?? sub.current_period_end,
])

async function applyStripeState(userId, stripeSub, db) {
  const priceId = stripeSub.items?.data?.[0]?.price?.id
  // Oduzimanje prava ne smije ovisiti o popisu cijena. Aktivna pretplata s
  // nepoznatom cijenom ide dalje i pada u derivePlanFromStripe.
  const revoke = stripeSub.status === 'canceled'
    || (!ACTIVE_STATUSES.includes(stripeSub.status) && !buildPriceMap().has(priceId))
  if (!revoke) return syncSubscriptionToSupabase(userId, stripeSub, db)

  await deactivateSubscription(stripeSub.id, db)
  return { plan: 'free', status: 'inactive', periodEnd: null }
}

/**
 * Upisuje trenutno stanje pretplate iz Stripea. Nakon upisa stanje čita ponovno:
 * ako se u međuvremenu promijenilo (npr. istodobni otkaz), upisuje novo.
 *
 * @param {import('stripe').Stripe.Subscription} stripeSub upravo dohvaćena pretplata
 */
export async function syncCurrentSubscription(userId, stripeSub, { stripe, db }) {
  let current = stripeSub
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await applyStripeState(userId, current, db)
    const latest = await stripe.subscriptions.retrieve(current.id, { expand: ['items.data.price'] })
    if (subscriptionState(latest) === subscriptionState(current)) return result
    current = latest
  }
  throw new Error('[billing] subscription kept changing during sync')
}

// ─── Public query helpers ─────────────────────────────────────────────────────

/**
 * Get the user's best active subscription record (highest valid plan).
 * Returns null when free tier (no active subscription).
 *
 * @param {string} userId
 * @returns {Promise<object|null>}
 * @throws {TierUnavailableError} kad baza ne odgovori
 */
async function loadUserSubscription(userId) {
  if (!userId) return null

  const db = createAdminClient()
  const { data, error } = await db
    .from('subscriptions')
    .select('id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end, updated_at')
    .eq('user_id', userId)
    .in('status', ACTIVE_STATUSES)

  if (error) {
    console.error('[billing] loadUserSubscription:', error.message)
    throw new TierUnavailableError('subscriptions')
  }
  return pickBestSubscription(data)
}

/** Kao loadUserSubscription, ali greška baze vraća null. */
export async function getUserSubscription(userId) {
  try {
    return await loadUserSubscription(userId)
  } catch (error) {
    if (error instanceof TierUnavailableError) return null
    throw error
  }
}

/**
 * Derive the effective plan tier for a user.
 * Checks subscription + expiry. Returns 'free' when nothing found.
 *
 * Grešku baze prijavljuje iznimkom, pa ruta može vratiti
 * tierUnavailableResponse() umjesto ponude za kupnju.
 *
 * @param {string} userId
 * @returns {Promise<'free'|'starter'|'pro'>}
 * @throws {TierUnavailableError}
 */
export async function loadUserTier(userId) {
  return resolveTier(userId, await loadUserSubscription(userId))
}

/** Vrijednost koja je potvrđena unatoč grešci baze. Ostale greške prosljeđuje. */
function knownTierOrThrow(error) {
  if (error instanceof TierUnavailableError) return error.knownTier
  throw error
}

/**
 * Kao loadUserTier, ali greška baze izgleda kao niži plan ('free'). Pristup se
 * ne otvara, no plaćeni korisnik ne razlikuje se od besplatnog. Za nove rute
 * koristi loadUserTier.
 */
export async function getUserTier(userId) {
  return loadUserTier(userId).catch(knownTierOrThrow)
}

async function resolveTier(userId, sub) {
  // Isto pravilo (plan + istek) kao u proxyju i useAuth-u.
  const ownTier = getEffectiveTier(sub)
  if (!userId || ownTier === 'pro' || !isParentLinkingV2Enabled()) return ownTier

  // Obiteljski račun: vrijedi i plan drugog člana obitelji. Greška → potvrđen je samo vlastiti plan.
  const { data, error } = await createAdminClient()
    .rpc('family_plan_for_user', { p_user_id: userId })
  if (error) {
    console.error('[billing] family_plan_for_user:', error.message)
    throw new TierUnavailableError('family_plan_for_user', ownTier)
  }
  return mergeFamilyTier(ownTier, data)
}

/**
 * Full entitlement object for a user — derive all feature flags at once.
 * More efficient than calling individual can* helpers sequentially.
 * Baca TierUnavailableError kad se plan ne može pročitati.
 *
 * @param {string} userId
 * @returns {Promise<{
 *   plan: 'free'|'starter'|'pro',
 *   subscriptionId: string|null,
 *   customerId: string|null,
 *   currentPeriodEnd: string|null,
 *   canAccessFullSimulator: boolean,
 *   canAccessAIResults: boolean,
 *   canAccessAskAI: boolean,
 *   canAccessPersonalizedPlan: boolean,
 * }>}
 */
export async function getUserEntitlements(userId) {
  const sub = await loadUserSubscription(userId)
  const tier = await resolveTier(userId, sub)

  return {
    plan:                       tier,
    subscriptionId:             sub?.stripe_subscription_id ?? null,
    customerId:                 sub?.stripe_customer_id     ?? null,
    currentPeriodEnd:           sub?.current_period_end     ?? null,
    // Package inclusion flags for legacy callers.
    canAccessFullSimulator:     hasCapabilityTier(FEATURES.DISCERE_PRACTICE_FULL, tier),
    canAccessAIResults:         hasCapabilityTier(FEATURES.DISCERE_AI_RESULTS, tier),
    canAccessAskAI:             hasCapabilityTier(FEATURES.DISCERE_AI_PER_TASK, tier),
    canAccessPersonalizedPlan:  hasCapabilityTier(FEATURES.DISCERE_PERSONALIZED_PLAN, tier),
  }
}

// ─── Convenience single-feature helpers ───────────────────────────────────────

/** @param {string} userId */
export async function canAccessFullSimulator(userId) {
  const tier = await getUserTier(userId)
  return hasCapabilityTier(FEATURES.DISCERE_PRACTICE_FULL, tier)
}

/** @param {string} userId */
export async function canAccessAIResults(userId) {
  const tier = await getUserTier(userId)
  return hasCapabilityTier(FEATURES.DISCERE_AI_RESULTS, tier)
}

/** @param {string} userId */
export async function canAccessAskAI(userId) {
  const tier = await getUserTier(userId)
  return hasCapabilityTier(FEATURES.DISCERE_AI_PER_TASK, tier)
}

// ─── Stripe refresh ───────────────────────────────────────────────────────────

/**
 * Pull fresh subscription state from Stripe and overwrite Supabase.
 * Use this after checkout success to avoid waiting for the webhook.
 * Returns updated entitlement info or null on failure.
 *
 * @param {string} userId
 * @returns {Promise<{ plan: string, status: string }|null>}
 */
export async function refreshSubscriptionState(userId) {
  if (!userId) return null

  const db     = createAdminClient()
  const stripe = getStripe()

  // Find their current subscription record
  const { data: sub } = await db
    .from('subscriptions')
    .select('stripe_subscription_id')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (!sub?.stripe_subscription_id) return null

  try {
    const stripeSub = await stripe.subscriptions.retrieve(
      sub.stripe_subscription_id,
      { expand: ['items.data.price'] }
    )
    return await syncCurrentSubscription(userId, stripeSub, { stripe, db })
  } catch (err) {
    console.error('[billing] refreshSubscriptionState:', err.message)
    return null
  }
}

/**
 * Lookup user_id from a Stripe customer ID.
 * Tries the subscriptions table first, then Stripe customer metadata.
 *
 * @param {string} customerId
 * @param {ReturnType<typeof createAdminClient>} [supabase]
 * @returns {Promise<string|null>}
 */
export async function userIdFromCustomer(customerId, supabase) {
  const db = supabase ?? createAdminClient()

  const { data } = await db
    .from('subscriptions')
    .select('user_id')
    .eq('stripe_customer_id', customerId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  return data?.user_id ?? null
}

/**
 * Lookup or create a Stripe customer for a user.
 * Reuses existing customer to prevent duplicates.
 *
 * @param {{ userId: string, email: string }} opts
 * @returns {Promise<string>} Stripe customer ID
 */
export async function getOrCreateStripeCustomer({ userId, email }) {
  const db     = createAdminClient()
  const stripe = getStripe()

  // Check existing record
  const { data: sub, error } = await db
    .from('subscriptions')
    .select('stripe_customer_id')
    .eq('user_id', userId)
    .not('stripe_customer_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) throw new Error(`[billing] stripe customer: ${error.message}`)

  if (sub?.stripe_customer_id) {
    // Verify it still exists in Stripe (defensive)
    try {
      const customer = await stripe.customers.retrieve(sub.stripe_customer_id)
      if (!customer.deleted) return sub.stripe_customer_id
    } catch (err) {
      // Only a missing customer may be replaced; an outage must not create a second one.
      if (err.code !== 'resource_missing') throw err
    }
  }

  // Prije prve kupnje kupac još nije u bazi. Potraži ga u Stripeu, a istodobnim
  // zahtjevima ključ vraća istog kupca, inače se otvorene sesije ne bi vidjele.
  const { data: known } = await stripe.customers.list({ email, limit: 100 })
  const own = known.find(customer => customer.metadata?.user_id === userId)
  if (own) return own.id

  const key = createHash('sha256').update(`${userId}:${email}`).digest('hex')
  const customer = await stripe.customers.create({
    email,
    metadata: { user_id: userId },
  }, { idempotencyKey: `customer-${key}` })
  return customer.id
}
