import type { FlowEvent } from './types'

/**
 * The contracts carrying the most premium among the signals this browser holds.
 *
 * Everything here is a sum of figures the backend published per signal. The
 * window is the client's ring buffer (at most 500 signals, filled from page
 * load), so the panel says so and never calls the result a session total.
 *
 * A MULTI_LEG signal is published as its dominant leg with the whole
 * structure in `legs`. Crediting the structure's premium to the dominant leg
 * would put the other legs' money under a contract that did not trade it, so
 * a signal with legs is split by leg, each leg under its own contract with its
 * own published size and premium.
 *
 * A figure that is not a finite, non-negative number is not added: it is
 * counted in `skipped`, because a sum that silently dropped or zero-filled a
 * term would be a different quantity under the same heading.
 */
export interface ContractLeader {
  /** `UNDERLYING|EXPIRY|STRIKE|C|P` — the grouping key, also a React key. */
  key: string
  underlying: string
  expiry: string
  strike: number
  option_type: 'C' | 'P'
  /** Summed `total_premium` of the signals (or legs) under this contract. */
  premium: number
  /** Summed `total_size`, in contracts. */
  size: number
  /** Signals that touched this contract. A multi-leg signal counts once per contract. */
  signals: number
  /** How many of those signals were not explicitly observed (`synthetic !== false`). */
  constructed: number
  /** The latest `created_at` among them, or null when none parses. */
  lastAt: string | null
}

export interface ContractLeaderboard {
  leaders: ContractLeader[]
  /** Contracts seen in total, before the limit. */
  contracts: number
  /** Signals or legs not added because a figure was not a finite, non-negative number. */
  skipped: number
}

interface Part {
  underlying: string
  expiry: string
  strike: number
  option_type: 'C' | 'P'
  premium: number
  size: number
}

function partsOf(e: FlowEvent): Part[] {
  const src = e.legs && e.legs.length > 0 ? e.legs : [e]
  return src.map(l => ({
    underlying: l.underlying,
    expiry: l.expiry,
    strike: l.strike,
    option_type: l.option_type,
    premium: l.total_premium,
    size: l.total_size,
  }))
}

const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

export function contractLeaders(events: readonly FlowEvent[], limit = 10): ContractLeaderboard {
  const byKey = new Map<string, ContractLeader & { lastMs: number }>()
  let skipped = 0

  for (const e of events) {
    const constructed = e.synthetic !== false
    const t = Date.parse(e.created_at)
    const seenInThisSignal = new Set<string>()
    for (const p of partsOf(e)) {
      if (!usable(p.premium) || !usable(p.size) || !Number.isFinite(p.strike)) {
        skipped += 1
        continue
      }
      const key = `${p.underlying}|${p.expiry}|${p.strike}|${p.option_type}`
      let row = byKey.get(key)
      if (!row) {
        row = {
          key, underlying: p.underlying, expiry: p.expiry, strike: p.strike, option_type: p.option_type,
          premium: 0, size: 0, signals: 0, constructed: 0, lastAt: null, lastMs: -Infinity,
        }
        byKey.set(key, row)
      }
      row.premium += p.premium
      row.size += p.size
      if (!seenInThisSignal.has(key)) {
        seenInThisSignal.add(key)
        row.signals += 1
        if (constructed) row.constructed += 1
        if (Number.isFinite(t) && t > row.lastMs) {
          row.lastMs = t
          row.lastAt = e.created_at
        }
      }
    }
  }

  const all = Array.from(byKey.values()).sort((a, b) =>
    b.premium - a.premium || b.signals - a.signals || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )
  const leaders = all.slice(0, Math.max(0, limit)).map(({ lastMs: _lastMs, ...r }) => r)
  return { leaders, contracts: all.length, skipped }
}
