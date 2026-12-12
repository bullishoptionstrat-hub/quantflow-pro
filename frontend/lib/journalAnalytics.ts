/**
 * Journal analytics over ONE account: the equity curve in R with its
 * drawdown, and the process-versus-outcome matrix.
 *
 * The sample is the one `journalStats` uses: CLOSED entries with a measured R.
 * An entry outside it is counted, never folded in as a zero. The curve and the
 * drawdown are sums of recorded R, facts at any size. A rate (a cell's share of
 * wins, an average R) is published only at MIN_SAMPLE measured trades, the
 * floor every other journal figure uses.
 *
 * The curve is ordered by when each trade closed (its last exit). A trade whose
 * close time does not parse cannot be placed, and is counted in `unplaced`
 * rather than put at either end.
 */
import { MIN_SAMPLE, closedAt, entriesOf, evaluateEntry, type Account, type JournalEntry } from './journal'

export interface EquityPoint {
  id: string
  closedAt: string
  r: number
  /** Cumulative R after this trade. */
  equityR: number
  /** Peak equity so far minus equity now; 0 at a new high. Never negative. */
  drawdownR: number
}

export interface EquityCurve {
  account: Account
  points: EquityPoint[]
  /** CLOSED entries with no measured R: not on the curve. */
  unmeasured: number
  /** Measured entries whose close time does not parse. */
  unplaced: number
  /** The largest drawdown, in R. Null with no points. */
  maxDrawdownR: number | null
  totalR: number | null
}

export function equityCurve(all: readonly JournalEntry[], account: Account): EquityCurve {
  const entries = entriesOf(all, account)
  const rows: { id: string; at: string; t: number; r: number }[] = []
  let unmeasured = 0
  let unplaced = 0
  for (const e of entries) {
    if (e.status !== 'CLOSED') continue
    const r = evaluateEntry(e, all).realized?.r
    if (typeof r !== 'number' || !Number.isFinite(r)) { unmeasured++; continue }
    const at = closedAt(e)
    const t = at === null ? NaN : Date.parse(at)
    if (at === null || !Number.isFinite(t)) { unplaced++; continue }
    rows.push({ id: e.id, at, t, r })
  }
  rows.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id))
  let equity = 0
  let peak = 0
  let maxDd = 0
  const points = rows.map((x) => {
    equity += x.r
    peak = Math.max(peak, equity)
    const dd = peak - equity
    maxDd = Math.max(maxDd, dd)
    return { id: x.id, closedAt: x.at, r: x.r, equityR: equity, drawdownR: dd }
  })
  return {
    account, points, unmeasured, unplaced,
    maxDrawdownR: points.length ? maxDd : null,
    totalR: points.length ? equity : null,
  }
}

export type ProcessGrade = 'CLEAN' | 'VIOLATION' | 'UNREVIEWED'
export type OutcomeGrade = 'WIN' | 'LOSS' | 'BREAKEVEN'
export const PROCESS_GRADES: readonly ProcessGrade[] = ['CLEAN', 'VIOLATION', 'UNREVIEWED']
export const OUTCOME_GRADES: readonly OutcomeGrade[] = ['WIN', 'LOSS', 'BREAKEVEN']

export interface MatrixCell { n: number; totalR: number; avgR: number | null }

export interface ProcessOutcomeMatrix {
  account: Account
  minSample: number
  measured: number
  cells: Record<ProcessGrade, Record<OutcomeGrade, MatrixCell>>
  /** Per process row: share of wins, only at MIN_SAMPLE measured trades in that row. */
  rowWinRate: Record<ProcessGrade, number | null>
}

export function processOutcomeMatrix(all: readonly JournalEntry[], account: Account): ProcessOutcomeMatrix {
  const entries = entriesOf(all, account)
  const blank = (): Record<OutcomeGrade, MatrixCell> => ({
    WIN: { n: 0, totalR: 0, avgR: null }, LOSS: { n: 0, totalR: 0, avgR: null }, BREAKEVEN: { n: 0, totalR: 0, avgR: null },
  })
  const cells: ProcessOutcomeMatrix['cells'] = { CLEAN: blank(), VIOLATION: blank(), UNREVIEWED: blank() }
  let measured = 0
  for (const e of entries) {
    if (e.status !== 'CLOSED') continue
    const ev = evaluateEntry(e, all)
    const r = ev.realized?.r
    if (typeof r !== 'number' || !Number.isFinite(r) || ev.process === null || ev.outcome === null) continue
    measured++
    const c = cells[ev.process][ev.outcome]
    c.n++
    c.totalR += r
  }
  const rowWinRate = { CLEAN: null, VIOLATION: null, UNREVIEWED: null } as Record<ProcessGrade, number | null>
  for (const p of PROCESS_GRADES) {
    const row = cells[p]
    const n = row.WIN.n + row.LOSS.n + row.BREAKEVEN.n
    if (n >= MIN_SAMPLE) rowWinRate[p] = row.WIN.n / n
    for (const o of OUTCOME_GRADES) if (row[o].n >= MIN_SAMPLE) row[o].avgR = row[o].totalR / row[o].n
  }
  return { account, minSample: MIN_SAMPLE, measured, cells, rowWinRate }
}
