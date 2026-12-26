import { vi } from 'vitest'

/** Mala baza u memoriji s dijelom Supabase upita koji naplata koristi. */
export function createBillingDb({ subscriptions = [], profiles = [], errors = {} } = {}) {
  const tables = { subscriptions, profiles }

  function from(table) {
    const filters = []
    let action = 'select'
    let patch = null
    let max = Infinity
    let order = null

    const run = () => {
      const failure = errors[`${table}.${action}`]
      if (failure) return { data: null, error: { message: failure } }
      if (action === 'upsert') {
        const existing = tables[table].find(row => row.stripe_subscription_id === patch.stripe_subscription_id)
        if (existing) Object.assign(existing, patch)
        else tables[table].push({ created_at: patch.updated_at, ...patch })
        return { data: null, error: null }
      }
      let rows = tables[table].filter(row => filters.every(test => test(row)))
      if (action === 'update') {
        rows.forEach(row => Object.assign(row, patch))
        return { data: null, error: null }
      }
      if (order) {
        const { column, ascending } = order
        rows = [...rows].sort((a, b) => (ascending ? 1 : -1) * String(a[column] ?? '').localeCompare(String(b[column] ?? '')))
      }
      return { data: rows.slice(0, max).map(row => ({ ...row })), error: null }
    }

    const query = {
      select: () => query,
      update: value => { action = 'update'; patch = value; return query },
      upsert: value => { action = 'upsert'; patch = value; return query },
      eq: (column, value) => { filters.push(row => row[column] === value); return query },
      in: (column, values) => { filters.push(row => values.includes(row[column])); return query },
      not: (column, _operator, value) => { filters.push(row => (row[column] ?? null) !== value); return query },
      order: (column, { ascending = true } = {}) => { order ??= { column, ascending }; return query },
      limit: count => { max = count; return query },
      maybeSingle: async () => {
        const { data, error } = run()
        if (error) return { data: null, error }
        if (data.length > 1) return { data: null, error: { message: 'multiple rows returned' } }
        return { data: data[0] ?? null, error: null }
      },
      then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
    }
    return query
  }

  return { tables, from: vi.fn(from), rpc: vi.fn() }
}
