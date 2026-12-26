import { vi } from 'vitest'
import { createBillingDb } from './bazaPretplata'

const RANK = { starter: 1, pro: 2 }

/**
 * Baza u memoriji s funkcijama iz migracije 20261226010000_subscription_state
 * (modul server). Svaka funkcija radi bez prekida, kao pod zaključavanjem u bazi.
 */
export function createLockedBillingDb({ deletedUsers = [], rpcErrors = {}, ...seed } = {}) {
  const db = createBillingDb(seed)
  const { subscriptions, profiles } = db.tables
  const fail = message => ({ data: null, error: { message } })

  function refresh(userId) {
    const rank = sub => sub.current_period_end && new Date(sub.current_period_end) <= new Date() ? 0 : RANK[sub.plan]
    const end = sub => sub.current_period_end ? Date.parse(sub.current_period_end) : Number.MAX_VALUE
    const best = subscriptions
      .filter(sub => sub.user_id === userId && ['active', 'trialing'].includes(sub.status))
      .sort((a, b) => rank(b) - rank(a) || end(b) - end(a))[0]
    Object.assign(profiles.find(({ id }) => id === userId), {
      plan_type: best?.plan ?? null, pro_expires_at: best?.current_period_end ?? null,
    })
  }

  const functions = {
    claim_stripe_webhook_event: () => ({ data: { status: 'claimed', claim_token: 't' }, error: null }),
    complete_stripe_webhook_event: () => ({ data: true, error: null }),
    fail_stripe_webhook_event: () => ({ data: true, error: null }),
    apply_subscription_state: p => {
      if (!RANK[p.p_plan] || !['active', 'trialing', 'past_due', 'incomplete', 'inactive'].includes(p.p_status)) return fail('BILLING_STATE_INVALID')
      if (!profiles.some(({ id }) => id === p.p_user_id)) return fail('BILLING_PROFILE_NOT_FOUND')
      let sub = subscriptions.find(row => row.stripe_subscription_id === p.p_subscription_id)
      if (sub && sub.user_id !== p.p_user_id) return fail('BILLING_OWNER_MISMATCH')
      if (!sub) subscriptions.push(sub = { user_id: p.p_user_id, stripe_subscription_id: p.p_subscription_id })
      Object.assign(sub, { plan: p.p_plan, status: p.p_status, stripe_customer_id: p.p_customer_id, current_period_end: p.p_period_end })
      refresh(p.p_user_id)
      return { data: null, error: null }
    },
    deactivate_subscription: ({ p_subscription_id: id }) => {
      const sub = subscriptions.find(row => row.stripe_subscription_id === id)
      if (!sub) return { data: false, error: null }
      Object.assign(sub, { status: 'inactive', current_period_end: new Date().toISOString() })
      refresh(sub.user_id)
      return { data: true, error: null }
    },
  }

  db.rpc.mockImplementation(async (name, params) => {
    if (rpcErrors[name]) return fail(rpcErrors[name])
    if (!functions[name]) throw new Error(`Nepoznata funkcija ${name}`)
    return functions[name](params)
  })
  db.auth = { admin: { getUserById: vi.fn(async id => deletedUsers.includes(id)
    ? { data: { user: null }, error: { status: 404, code: 'user_not_found' } }
    : { data: { user: { id } }, error: null }) } }
  return db
}
