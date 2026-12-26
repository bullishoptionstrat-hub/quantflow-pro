import type { FlowEvent } from './types'

/**
 * Per-underlying premium by time bucket, split by the sentiment each signal
 * was published with, over the signals this browser holds.
 *
 * Everything is a sum of published figures. The side is the signal's own
 * `sentiment` (BULLISH / BEARISH / NEUTRAL) as the backend published it; it is
 * never re-derived here, and a sentiment that is none of the three is its own
 * `unknown` column rather than being assigned to one. A MULTI_LEG signal's
 * premium is the sum of its legs (the signal's own `total_premium` is its
 * dominant leg only), credited to the signal's one sentiment, because the
 * sentiment is a claim about the structure, not about each leg.
 *
 * The window is the client's ring buffer (at most 500 signals, since page
 * load). A bucket is `bucketMinutes` wide, aligned to the epoch, so it lines up
 * with New York minutes. A signal whose premium is not a finite, non-negative
 * number, or whose `created_at` does not parse, is counted in `skipped` and
 * never added as zero. No rate or ratio is computed: `net` is bullish minus
 * bearish premium in the bucket, both of which are shown beside it.
 */
export interface PremiumBucket {
  /** Epoch ms at which the bucket starts. */
  startMs: number
  bullish: number
  bearish: number
  neutral: number
  unknown: number
  /** bullish − bearish, in dollars. */
  net: number
  signals: number
  /** Signals not explicitly observed (`synthetic !== false`). */
  constructed: number
}

export interface UnderlyingTimeline {
  underlying: string
  /** Oldest first. Only buckets with at least one signal. */
  buckets: PremiumBucket[]
  total: number
  signals: number
  constructed: number
}

export interface PremiumTimeline {
  underlyings: UnderlyingTimeline[]
  /** Underlyings seen in total, before the limit. */
  seen: number
  skipped: number
  bucketMinutes: number
}

const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

function premiumOf(e: FlowEvent): number | null {
  if (e.legs && e.legs.length > 0) {
    let sum = 0
    for (const l of e.legs) {
      if (!usable(l.total_premium)) return null
      sum += l.total_premium
    }
    return sum
  }
  return usable(e.total_premium) ? e.total_premium : null
}

export function premiumTimeline(events: readonly FlowEvent[], bucketMinutes = 5, limit = 3): PremiumTimeline {
  if (!(Number.isInteger(bucketMinutes) && bucketMinutes > 0)) throw new Error('bucketMinutes must be a positive integer')
  const width = bucketMinutes * 60_000
  const byUnderlying = new Map<string, Map<number, PremiumBucket>>()
  let skipped = 0

  for (const e of events) {
    const t = Date.parse(e.created_at)
    const premium = premiumOf(e)
    if (!Number.isFinite(t) || premium === null || typeof e.underlying !== 'string' || e.underlying === '') {
      skipped += 1
      continue
    }
    const start = Math.floor(t / width) * width
    let buckets = byUnderlying.get(e.underlying)
    if (!buckets) { buckets = new Map(); byUnderlying.set(e.underlying, buckets) }
    let b = buckets.get(start)
    if (!b) {
      b = { startMs: start, bullish: 0, bearish: 0, neutral: 0, unknown: 0, net: 0, signals: 0, constructed: 0 }
      buckets.set(start, b)
    }
    if (e.sentiment === 'BULLISH') b.bullish += premium
    else if (e.sentiment === 'BEARISH') b.bearish += premium
    else if (e.sentiment === 'NEUTRAL') b.neutral += premium
    else b.unknown += premium
    b.net = b.bullish - b.bearish
    b.signals += 1
    if (e.synthetic !== false) b.constructed += 1
  }

  const all: UnderlyingTimeline[] = Array.from(byUnderlying.entries()).map(([underlying, m]) => {
    const buckets = Array.from(m.values()).sort((a, b) => a.startMs - b.startMs)
    return {
      underlying,
      buckets,
      total: buckets.reduce((s, b) => s + b.bullish + b.bearish + b.neutral + b.unknown, 0),
      signals: buckets.reduce((s, b) => s + b.signals, 0),
      constructed: buckets.reduce((s, b) => s + b.constructed, 0),
    }
  })
  all.sort((a, b) => b.total - a.total || b.signals - a.signals || (a.underlying < b.underlying ? -1 : a.underlying > b.underlying ? 1 : 0))
  return { underlyings: all.slice(0, Math.max(0, limit)), seen: all.length, skipped, bucketMinutes }
}
