import { NextResponse } from 'next/server'

/**
 * Plan se nije mogao pročitati (greška baze). To NIJE isto što i besplatan plan.
 * `knownTier` je ono što je ipak potvrđeno, npr. vlastiti plan kad padne samo
 * provjera obiteljskog. Pristup se smije otvoriti samo prema njemu.
 */
export class TierUnavailableError extends Error {
  constructor(message, knownTier = 'free') {
    super(message)
    this.name = 'TierUnavailableError'
    this.code = 'TIER_UNAVAILABLE'
    this.knownTier = knownTier
  }
}

/** Odgovor za rutu: pokušaj ponovno, bez ponude za kupnju. */
export function tierUnavailableResponse() {
  return NextResponse.json(
    { error: 'Tvoj plan trenutačno ne možemo provjeriti. Pokušaj ponovno za nekoliko trenutaka.', code: 'TIER_UNAVAILABLE' },
    { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' } }
  )
}
