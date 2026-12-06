/**
 * Journal analytics by one dimension: playbook (the ticket's model), killzone
 * (the profile window the fill fell in), instrument, session profile, process
 * grade or tag. Always over ONE account: LIVE and PAPER are never pooled.
 *
 * The sample is the one `journalStats` uses: CLOSED entries with a measured R.
 * Every bucket reports its counts and summed R; a win rate and average R are
 * published for a bucket only at MIN_SAMPLE measured trades, the same floor as
 * the whole-journal figure. Splitting a journal makes every slice smaller, so
 * most buckets will show counts only — which is the honest answer.
 *
 * By tag, one trade can sit in several buckets (and in none), so tag buckets do
 * not sum to the total; `overlapping` says so. A missing model or profile is
 * its own bucket (`NONE`), never folded into another.
 */
import { MIN_SAMPLE, entriesOf, evaluateEntry, type Account, type JournalEntry } from './journal'
import { SESSION_PROFILES, type SessionProfileId } from './tradeTicket'

export type BreakdownDimension = 'playbook' | 'killzone' | 'symbol' | 'sessionProfile' | 'process' | 'tag'
export const BREAKDOWN_DIMENSIONS: readonly BreakdownDimension[] = ['playbook', 'killzone', 'symbol', 'sessionProfile', 'process', 'tag']

/**
 * The window of the ticket's session profile that the fill's New York clock
 * time fell in (start inclusive, end exclusive). NONE without a fill time or a
 * profile; OUTSIDE when the fill fell in none of the profile's windows.
 */
export function killzoneOf(e: JournalEntry): string {
  const profile = e.ticket.sessionProfile as SessionProfileId | null
  const def = profile ? SESSION_PROFILES[profile] : undefined
  const t = e.fill ? Date.parse(e.fill.at) : NaN
  if (!def || !Number.isFinite(t)) return 'NONE'
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t)
  const hh = Number(parts.find((p) => p.type === 'hour')?.value)
  const mm = Number(parts.find((p) => p.type === 'minute')?.value)
  const now = hh * 60 + mm
  const mins = (x: string) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5))
  const w = def.windows.find((x) => now >= mins(x.from) && now < mins(x.to))
  return w ? w.name : 'OUTSIDE'
}

export interface BreakdownBucket {
  key: string
  measured: number
  wins: number
  losses: number
  breakeven: number
  totalR: number
  /** Null below MIN_SAMPLE measured trades. */
  rates: { winRate: number; avgR: number } | null
}

export interface Breakdown {
  account: Account
  dimension: BreakdownDimension
  minSample: number
  measured: number
  overlapping: boolean
  buckets: BreakdownBucket[]
}

function keysOf(e: JournalEntry, dim: BreakdownDimension, ev: ReturnType<typeof evaluateEntry>): string[] {
  const label = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : 'NONE')
  switch (dim) {
    case 'playbook': return [label(e.ticket.model)]
    case 'killzone': return [killzoneOf(e)]
    case 'symbol': return [label(e.ticket.symbol)]
    case 'sessionProfile': return [label(e.ticket.sessionProfile)]
    case 'process': return [ev.process ?? 'NONE']
    case 'tag': {
      const t = [...ev.autoTags, ...e.tags]
      return t.length ? Array.from(new Set(t)) : ['UNTAGGED']
    }
  }
}

export function journalBreakdown(all: readonly JournalEntry[], dimension: BreakdownDimension, account: Account): Breakdown {
  const entries = entriesOf(all, account)
  const map = new Map<string, BreakdownBucket>()
  let measured = 0
  for (const e of entries) {
    if (e.status !== 'CLOSED') continue
    const ev = evaluateEntry(e, entries)
    const r = ev.realized?.r
    if (r === null || r === undefined || !Number.isFinite(r)) continue
    measured++
    for (const key of keysOf(e, dimension, ev)) {
      let b = map.get(key)
      if (!b) { b = { key, measured: 0, wins: 0, losses: 0, breakeven: 0, totalR: 0, rates: null }; map.set(key, b) }
      b.measured++
      b.totalR += r
      if (ev.outcome === 'WIN') b.wins++
      else if (ev.outcome === 'LOSS') b.losses++
      else b.breakeven++
    }
  }
  const buckets = Array.from(map.values())
  for (const b of buckets) if (b.measured >= MIN_SAMPLE) b.rates = { winRate: b.wins / b.measured, avgR: b.totalR / b.measured }
  buckets.sort((a, b) => b.measured - a.measured || a.key.localeCompare(b.key))
  return { account, dimension, minSample: MIN_SAMPLE, measured, overlapping: dimension === 'tag', buckets }
}
