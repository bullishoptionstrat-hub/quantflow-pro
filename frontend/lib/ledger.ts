/**
 * The Level Ledger as the browser reads it (`GET /api/ledger`, L-001).
 *
 * The backend decides every number. This module only finds the row that
 * answers a question and says what it may show: a hold rate and its Wilson
 * interval when the backend published one at n ≥ the floor it states, and
 * `n=k of 30 — no rate yet` otherwise. A rate is never computed here, and a
 * rate the backend sent below its own floor is not shown.
 *
 * `ledgerWire.test.ts` (backend) holds these interfaces to what the route
 * actually publishes.
 */

export type Killzone = 'NY_AM' | 'NY_LUNCH' | 'NY_PM' | 'OUTSIDE_RTH'

export interface LedgerRow {
  levelType: string
  symbol: string
  windowMinutes: number
  killzone: Killzone
  methodVersion: string
  published: number
  pending: number
  held: number
  broke: number
  untested: number
  gaps: number
  missingMinutes: number
  n: number
  minSample: number
  holdRate: number | null
  wilson95: { low: number; high: number } | null
  suppressed: string | null
}

export interface LedgerMiss {
  eventId: string
  symbol: string
  levelType: string
  price: number
  side: string
  knownAt: number
  breakAt: number
}

export interface LedgerResponse {
  rows: LedgerRow[]
  recentMisses: LedgerMiss[]
  totals: { published: number; graded: number; pending: number; gaps: number }
  minSample: number
  method: { hypothesis: string; rulesVersion: string; methodVersion: string; params: Record<string, number> }
  grading: { barSource: string | null; reason: string | null }
  store: { kind: 'memory' | 'supabase' | null; reason: string }
  disclaimer: string
}

/** L-001's killzones, from New York clock minutes. Same boundaries as the backend's `killzoneOf`. */
export function killzoneOfMinutes(m: number | null): Killzone | null {
  if (m === null || !Number.isFinite(m)) return null
  if (m >= 570 && m < 720) return 'NY_AM'
  if (m >= 720 && m < 810) return 'NY_LUNCH'
  if (m >= 810 && m < 960) return 'NY_PM'
  return 'OUTSIDE_RTH'
}

export type BaseRate =
  | { kind: 'RATE'; n: number; holdRate: number; wilson95: { low: number; high: number }; text: string }
  | { kind: 'NO_RATE'; n: number; minSample: number; text: string }

const pct = (x: number) => `${Math.round(x * 100)}%`

export function progressText(n: number, minSample: number): string {
  return `n=${n} of ${minSample} — no rate yet`
}

/** What a row may show. A rate only with its interval, and only at or above the floor. */
export function baseRateOf(row: LedgerRow | undefined, minSample: number): BaseRate {
  if (row === undefined) return { kind: 'NO_RATE', n: 0, minSample, text: progressText(0, minSample) }
  const floor = Math.max(minSample, row.minSample)
  if (row.n >= floor && row.holdRate !== null && row.wilson95 !== null && Number.isFinite(row.holdRate)) {
    return {
      kind: 'RATE', n: row.n, holdRate: row.holdRate, wilson95: row.wilson95,
      text: `held ${pct(row.holdRate)} [${pct(row.wilson95.low)}–${pct(row.wilson95.high)}], n=${row.n}`,
    }
  }
  return { kind: 'NO_RATE', n: row.n, minSample: floor, text: progressText(row.n, floor) }
}

/**
 * The ledger's base rate for one level type on one symbol in one killzone,
 * under the method version the backend runs now. Rows from another method
 * version answer a different question and are never used.
 */
export function baseRateFor(r: LedgerResponse, q: { symbol: string; levelType: string; killzone: Killzone }): BaseRate {
  const row = r.rows.find((x) => x.symbol === q.symbol && x.levelType === q.levelType && x.killzone === q.killzone
    && x.methodVersion === r.method.methodVersion)
  return baseRateOf(row, r.minSample)
}

export const KILLZONE_LABEL: Record<Killzone, string> = {
  NY_AM: 'NY AM (09:30–12:00 ET)',
  NY_LUNCH: 'NY lunch (12:00–13:30 ET)',
  NY_PM: 'NY PM (13:30–16:00 ET)',
  OUTSIDE_RTH: 'outside regular hours',
}
